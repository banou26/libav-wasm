// Exercise the Wasm muxer with failures that cannot be injected through the browser API.
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libavutil/channel_layout.h"
#include "libavutil/mem.h"
#include "libavformat/avformat.h"
#include "libavformat/movenc.h"
#include "libavformat/nal.h"

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "Failed at line %d: %s\n", __LINE__, #expr); exit(1); } } while (0)

static int written;

static int count_bytes(void *opaque, const uint8_t *buf, int size,
                       enum AVIODataMarkerType type, int64_t time)
{
    written += size;
    return size;
}

static int no_space(void *opaque, const uint8_t *buf, int size)
{
    return AVERROR(ENOSPC);
}

enum Failure { BUFFERED_WRITE, SAMPLE_TABLE, DELAYED_HEADER };

static void failed_write(enum Failure failure, int trailer)
{
    AVFormatContext *out = NULL;
    AVDictionary *opts = NULL;
    AVPacket *pkt = av_packet_alloc();
    const uint8_t avcc[] = { 1, 66, 0, 30, 255, 224, 0 };
    const int expected = failure == BUFFERED_WRITE ? AVERROR(ENOSPC) :
                         failure == SAMPLE_TABLE ? AVERROR(ENOMEM) : AVERROR(EINVAL);
    written = 0;
    CHECK(avformat_alloc_output_context2(&out, NULL, "mp4", NULL) == 0);
    AVStream *st = avformat_new_stream(out, NULL);
    st->codecpar->codec_type = AVMEDIA_TYPE_VIDEO;
    st->codecpar->codec_id = AV_CODEC_ID_H264;
    st->codecpar->width = st->codecpar->height = 128;
    st->time_base = (AVRational){ 1, 90000 };
    st->codecpar->extradata = av_mallocz(sizeof(avcc) + AV_INPUT_BUFFER_PADDING_SIZE);
    memcpy(st->codecpar->extradata, avcc, sizeof(avcc));
    st->codecpar->extradata_size = sizeof(avcc);
    out->pb = avio_alloc_context(av_malloc(65536), 65536, 1, NULL, NULL, NULL, NULL);
    out->pb->write_data_type = count_bytes;
    if (failure == DELAYED_HEADER) {
        // No AC-3 packet ever arrives to supply this track's configuration.
        AVStream *audio = avformat_new_stream(out, NULL);
        audio->codecpar->codec_type = AVMEDIA_TYPE_AUDIO;
        audio->codecpar->codec_id = AV_CODEC_ID_AC3;
        audio->codecpar->sample_rate = 48000;
        audio->codecpar->frame_size = 1536;
        av_channel_layout_default(&audio->codecpar->ch_layout, 2);
        av_dict_set(&opts, "movflags", "frag_custom+empty_moov+default_base_moof+delay_moov", 0);
    } else {
        av_dict_set(&opts, "movflags", "frag_custom+empty_moov+default_base_moof", 0);
    }
    CHECK(avformat_write_header(out, &opts) == 0);
    av_dict_free(&opts);
    avio_flush(out->pb);
    CHECK(failure == DELAYED_HEADER ? written == 0 : written > 0);
    written = 0;

    CHECK(av_new_packet(pkt, 4096) == 0);
    memset(pkt->data, 5, pkt->size);
    pkt->flags = AV_PKT_FLAG_KEY;
    pkt->duration = 3000;
    pkt->dts = pkt->pts = 0;
    MOVTrack *track = st->priv_data;
    if (failure == SAMPLE_TABLE) {
        CHECK(track->cluster_capacity == 0);
        av_max_alloc(MOV_INDEX_CLUSTER_SIZE * sizeof(*track->cluster) - 1);
        int ret = av_write_frame(out, pkt);
        av_max_alloc(INT_MAX);
        CHECK(ret == expected);
        CHECK(av_buffer_get_ref_count(pkt->buf) == 1);
    } else {
        CHECK(av_write_frame(out, pkt) == 0);
        CHECK(av_buffer_get_ref_count(pkt->buf) == 2);
    }
    if (failure == BUFFERED_WRITE) {
        track->mdat_buf->write_packet = no_space;
        pkt->dts = pkt->pts = 3000;
        pkt->size = 32;
        CHECK(av_write_frame(out, pkt) == 0);
        CHECK(track->mdat_buf->error == expected);
        pkt->dts = pkt->pts = 6000;
        pkt->size = 4096;
        CHECK(av_write_frame(out, pkt) == 0);
        CHECK(av_buffer_get_ref_count(pkt->buf) == 3);
    }

    int ret = trailer ? av_write_trailer(out) : av_write_frame(out, NULL);
    CHECK(ret == expected);
    CHECK(written == 0);
    CHECK(av_buffer_get_ref_count(pkt->buf) == 1);
    av_packet_free(&pkt);
    av_freep(&out->pb->buffer);
    avio_context_free(&out->pb);
    avformat_free_context(out);
}

static void truncated_unit(void)
{
    uint8_t packet[96 + AV_INPUT_BUFFER_PADDING_SIZE] = { 0, 0, 1 };
    NALUList list = { 0 };
    // Vary the alignment of the last 00 00 01 through both SIMD loop widths.
    for (int n = 2; n <= 80; n++) {
        memset(packet + 3, 0x65, n);
        packet[n + 3] = packet[n + 4] = 0;
        packet[n + 5] = 1;
        int bytes = ff_nal_units_create_list(&list, packet, n + 6);
        CHECK(list.nb_nalus == 1 && list.nalus[0].size == n + 3 && bytes == n + 7);
        // With one more byte it really does start a second unit.
        packet[n + 6] = 0x65;
        bytes = ff_nal_units_create_list(&list, packet, n + 7);
        CHECK(list.nb_nalus == 2 && list.nalus[0].size == n && list.nalus[1].size == 1 && bytes == n + 9);
    }
    av_free(list.nalus);
}

static void missing_audio_buffer(void)
{
    AVFormatContext *out = NULL;
    AVDictionary *opts = NULL;
    AVPacket *pkt = av_packet_alloc();
    const uint8_t config[] = { 0x11, 0x90 }; // AAC-LC, 48 kHz, stereo
    CHECK(avformat_alloc_output_context2(&out, NULL, "mp4", NULL) == 0);
    AVStream *st = avformat_new_stream(out, NULL);
    st->codecpar->codec_type = AVMEDIA_TYPE_AUDIO;
    st->codecpar->codec_id = AV_CODEC_ID_AAC;
    st->codecpar->sample_rate = 48000;
    st->codecpar->frame_size = 1024;
    av_channel_layout_default(&st->codecpar->ch_layout, 2);
    st->codecpar->extradata = av_mallocz(sizeof(config) + AV_INPUT_BUFFER_PADDING_SIZE);
    memcpy(st->codecpar->extradata, config, sizeof(config));
    st->codecpar->extradata_size = sizeof(config);
    out->pb = avio_alloc_context(av_malloc(65536), 65536, 1, NULL, NULL, NULL, NULL);
    out->pb->write_data_type = count_bytes;
    av_dict_set(&opts, "movflags", "frag_custom+empty_moov+default_base_moof", 0);
    CHECK(avformat_write_header(out, &opts) == 0);
    av_dict_free(&opts);
    avio_flush(out->pb);
    written = 0;

    CHECK(av_new_packet(pkt, 16) == 0);
    memset(pkt->data, 0, pkt->size);
    pkt->duration = 1024;
    pkt->dts = pkt->pts = 0;
    av_max_alloc(1024); // permits packet references but not avio_open_dyn_buf()
    int ret = av_write_frame(out, pkt);
    av_max_alloc(INT_MAX);
    CHECK(ret == AVERROR(ENOMEM));
    CHECK(((MOVTrack *)st->priv_data)->mdat_buf == NULL);
    CHECK(av_write_frame(out, NULL) == AVERROR(ENOMEM));
    CHECK(av_write_trailer(out) == AVERROR(ENOMEM));
    CHECK(written == 0);
    av_packet_free(&pkt);
    av_freep(&out->pb->buffer);
    avio_context_free(&out->pb);
    avformat_free_context(out);
}

int main(void)
{
    truncated_unit();
    missing_audio_buffer();
    for (int failure = BUFFERED_WRITE; failure <= DELAYED_HEADER; failure++) {
        failed_write(failure, 0);
        failed_write(failure, 1);
    }
    return 0;
}

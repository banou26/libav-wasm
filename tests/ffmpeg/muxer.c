// Exercise the Wasm bitstream parsers and muxer below the browser API.
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libavutil/channel_layout.h"
#include "libavutil/mem.h"
#include "libavcodec/h2645_parse.h"
#include "libavformat/avformat.h"
#include "libavformat/movenc.h"
#include "libavformat/nal.h"

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "Failed at line %d: %s\n", __LINE__, #expr); exit(1); } } while (0)

static int written, direct_header;

static int count_bytes(void *opaque, const uint8_t *buf, int size,
                       enum AVIODataMarkerType type, int64_t time)
{
    const AVIOContext *io = opaque;
    if (io && io->direct && buf == io->buffer && size >= 8 && !memcmp(buf + size - 4, "mdat", 4))
        direct_header = size;
    written += size;
    return size;
}

static int no_space(void *opaque, const uint8_t *buf, int size)
{
    return AVERROR(ENOSPC);
}

enum Failure { BUFFERED_WRITE, SAMPLE_TABLE, DELAYED_HEADER };

static AVFormatContext *video_output(AVPacket *pkt, int delayed)
{
    AVFormatContext *out = NULL;
    AVDictionary *opts = NULL;
    const uint8_t avcc[] = { 1, 66, 0, 30, 255, 224, 0 };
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
    out->pb->opaque = out->pb;
    out->pb->write_data_type = count_bytes;
    if (delayed) {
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
    CHECK(delayed ? written == 0 : written > 0);
    written = 0;

    CHECK(av_new_packet(pkt, 4096) == 0);
    memset(pkt->data, 5, pkt->size);
    pkt->flags = AV_PKT_FLAG_KEY;
    pkt->duration = 3000;
    pkt->dts = pkt->pts = 0;
    return out;
}

static void free_output(AVFormatContext *out, AVPacket *pkt)
{
    av_packet_free(&pkt);
    av_freep(&out->pb->buffer);
    avio_context_free(&out->pb);
    avformat_free_context(out);
}

static void failed_write(enum Failure failure, int trailer)
{
    AVPacket *pkt = av_packet_alloc();
    AVFormatContext *out = video_output(pkt, failure == DELAYED_HEADER);
    MOVTrack *track = out->streams[0]->priv_data;
    const int expected = failure == BUFFERED_WRITE ? AVERROR(ENOSPC) :
                         failure == SAMPLE_TABLE ? AVERROR(ENOMEM) : AVERROR(EINVAL);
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
    free_output(out, pkt);
}

static void fragment_index(int fail)
{
    AVPacket *pkt = av_packet_alloc();
    AVFormatContext *out = video_output(pkt, 0);
    int header = 0;
    for (int i = 0; i < 128; i++) {
        // Leave exactly eight bytes for mdat, then fewer. The full size
        // must always reach the direct writer before the first payload.
        if (!fail && i >= 1 && i <= 8) {
            out->pb->buffer_size = header - (i - 1);
            out->pb->buf_end = out->pb->buffer + out->pb->buffer_size;
        }
        written = direct_header = 0;
        pkt->dts = pkt->pts = 3000 * i;
        CHECK(av_write_frame(out, pkt) == 0);
        CHECK(av_write_frame(out, NULL) >= 0);
        if (!i) header = direct_header;
        CHECK(header > 8 && direct_header >= 8);
        CHECK(written == header + pkt->size);
        CHECK(av_buffer_get_ref_count(pkt->buf) == 1);
    }
    written = 0;
    // The temporary AVIO context fits, but growing its index past 1 KiB fails.
    if (fail) av_max_alloc(1800);
    int ret = av_write_trailer(out);
    av_max_alloc(INT_MAX);
    CHECK(fail ? ret == AVERROR(ENOMEM) : ret >= 0);
    CHECK(written == (fail ? 0 : 24 + 24 + 19 * 128));
    free_output(out, pkt);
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

static void escaped_unit(void)
{
    uint8_t packet[256 + AV_INPUT_BUFFER_PADDING_SIZE] = { 0 };
    uint8_t unescaped[sizeof(packet)];
    // Cross both SIMD loop widths with 00 00 03 01 followed by a real prefix.
    for (int n = 1; n <= 160; n++) {
        int skipped[2];
        H2645RBSP rbsp = { .rbsp_buffer = unescaped };
        H2645NAL nal = { .skipped_bytes_pos = skipped, .skipped_bytes_pos_size = 2 };
        memset(packet, 0x65, 256);
        memcpy(packet + n, (uint8_t[]){ 0, 0, 3, 1, 0x65, 0, 0, 1 }, 8);
        CHECK(ff_h2645_extract_rbsp(packet, 256, &rbsp, &nal, 1) == n + 5);
        CHECK(nal.skipped_bytes == 1 && skipped[0] == n + 1);
        CHECK(nal.size == n + 4 && !memcmp(nal.data, packet, n + 2));
        CHECK(nal.data[n + 2] == 1 && nal.data[n + 3] == 0x65);

        // Without an escape, small-padding callers borrow the original bytes.
        packet[n + 2] = 1;
        CHECK(ff_h2645_extract_rbsp(packet, 256, &rbsp, &nal, 1) == n);
        CHECK(nal.skipped_bytes == 0 && nal.size == n && nal.data == packet);

        // The last three bytes can start a unit. A 05 in place of 01 does not.
        rbsp.rbsp_buffer_size = 0;
        CHECK(ff_h2645_extract_rbsp(packet, n + 3, &rbsp, &nal, 1) == n);
        packet[n + 2] = 5;
        memset(unescaped, 0xff, sizeof(unescaped));
        CHECK(ff_h2645_extract_rbsp(packet, n + 3, &rbsp, &nal, 0) == n + 3);
        CHECK(nal.data == unescaped && nal.size == n + 3 && !memcmp(nal.data, packet, n + 3));
        for (int i = 0; i < AV_INPUT_BUFFER_PADDING_SIZE; i++)
            CHECK(unescaped[n + 3 + i] == 0);
    }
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
    free_output(out, pkt);
}

int main(void)
{
    fragment_index(1);
    fragment_index(0);
    truncated_unit();
    escaped_unit();
    missing_audio_buffer();
    for (int failure = BUFFERED_WRITE; failure <= DELAYED_HEADER; failure++) {
        failed_write(failure, 0);
        failed_write(failure, 1);
    }
    return 0;
}

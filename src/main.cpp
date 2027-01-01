#include <emscripten.h>
#include <emscripten/val.h>
#include <emscripten/bind.h>
#include <vector>
#include <string>
#include <cmath>
#include <cstring>
#include <algorithm>
#include <set>
#include <map>
#include <deque>
#include <memory>
#include <stdexcept>
#include <string_view>
#include <utility>

extern "C" {
  #include <libavformat/avio.h>
  #include <libavcodec/avcodec.h>
  #include <libavcodec/bsf.h>
  #include <libavformat/avformat.h>
  #include <libswscale/swscale.h>
  #include <libavutil/opt.h>
  #include <libavutil/pixdesc.h>
  #include <libavutil/audio_fifo.h>
  #include <libavutil/intreadwrite.h>
  #include <libswresample/swresample.h>
}

using namespace emscripten;
using namespace std;

// Under JSPI a method that suspends has to be bound with the async policy, or embind hands back a plain
// export and the first `.await()` traps with "trying to suspend without WebAssembly.promising". It cannot
// be unconditional: libembind asserts `!isAsync` whenever JSPI is off, so the Asyncify build would refuse
// to start. `make` builds both, and the JSPI target defines LIBAV_JSPI. See the Makefile.
#ifdef LIBAV_JSPI
#define SUSPENDS , emscripten::async()
#else
#define SUSPENDS
#endif

static inline std::string ffmpegErrStr(int errnum) {
  char buf[AV_ERROR_MAX_STRING_SIZE] = {0};
  av_strerror(errnum, buf, sizeof(buf));
  return std::string(buf);
}

/**
 * Which codecs survive to the output, and in what form.
 *
 * The output is always fragmented mp4 for MediaSource, so a stream is only worth keeping when mp4 can
 * carry it AND a browser can decode it AND we can name it in a `codecs=` string. All three matter: a
 * track the muxer accepts but we cannot name produces an mp4 that MediaSource refuses outright, which is
 * strictly worse than not muxing it at all.
 *
 * This is deliberately an allow-list rather than a deny-list. avformat_query_codec answers the first
 * question only, and answers it for the muxer in general: it says yes to ac3, whose mp4 sample entry is
 * filled from the first packet, so empty_moov cannot write a header before one arrives and the write
 * fails with "Cannot write moov atom before AC3 packets". Enumerating what works is the only check that
 * covers all three questions at once.
 *
 * Video has no list here on purpose. parse_video_mime_type's switch is the list: a codec it cannot name
 * is a codec that cannot reach a browser, and a second list beside it would only be something to disagree
 * with.
 */
static inline const char* audio_passthrough_name(AVCodecID codec_id) {
  switch (codec_id) {
    case AV_CODEC_ID_AAC:  return "aac";
    case AV_CODEC_ID_OPUS: return "opus";
    case AV_CODEC_ID_FLAC: return "flac";
    case AV_CODEC_ID_AC3:  return "ac3";
    case AV_CODEC_ID_EAC3: return "eac3";
    default:               return nullptr;
  }
}

/** What an AudioSpecificConfig (ISO/IEC 14496-3 1.6.2.1) says. With SBR the rate is half of what comes out of the decoder. */
struct AacConfig {
  static constexpr int RATES[16] = { 96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350 };
  int type = 0, rate = 0, channels = -1;

  AacConfig() = default;
  AacConfig(const uint8_t* data, int size) {
    if (!data || size < 2) return;
    uint64_t bits = 0;
    for (int i = 0; i < 8; i++) bits = (bits << 8) | (i < size ? data[i] : 0);
    int at = 0;
    const auto read = [&](int count) {
      const uint64_t value = (bits >> (64 - at - count)) & ((1ull << count) - 1);
      at += count;
      return int(value);
    };
    if ((type = read(5)) == 31) type = 32 + read(6);
    const int index = read(4);
    rate = index == 15 ? read(24) : RATES[index];
    if (at + 4 <= size * 8) channels = read(4);
  }

  /** What the header of an ADTS frame says (1.A.2.2). A recording can start in the middle of a frame, which has none. */
  static AacConfig adts(const uint8_t* data, int size) {
    AacConfig config;
    if (size < 4 || data[0] != 0xff || (data[1] & 0xf6) != 0xf0) return config;
    config.type = (data[2] >> 6) + 1;
    config.rate = RATES[data[2] >> 2 & 15];
    config.channels = (data[2] & 1) << 2 | data[3] >> 6;
    return config;
  }

  /** Whether FFmpeg's encoder can write frames that fit: 1024 samples each, unlike in the later types, and a numbered layout. */
  bool writable() const { return rate > 0 && (type <= 5 || type == 29) && channels >= 1 && channels <= 7; }
  bool operator!=(const AacConfig& other) const { return type != other.type || rate != other.rate || channels != other.channels; }
};

/**
 * Whether an aac track's channelConfiguration (AudioSpecificConfig, ISO/IEC 14496-3 1.6.2.1) is one Chromium's mp4
 * parser has no layout for: 0, which names the layout in a program config element, or 8 and up. Chromium refuses
 * both (`RCHECK(channel_config_ != 0)` and `channel_config_ >= kADTSChannelLayoutTable.size()` in
 * media/formats/mp4/aac.cc), and with them the whole init segment, while Firefox plays them. FFmpeg's aac encoder
 * writes 0 for every layout without a number, 5.1(side) among them, which is how it reads the 5.1 of an E-AC-3
 * source, 11 for 6.1(back) and 12 for 7.1. Measured 2026-11-05 on Chrome 156 and Firefox 157.
 */
static bool chrome_refuses_aac_layout(const AVCodecParameters* par) {
  const int channels = AacConfig(par->extradata, par->extradata_size).channels;
  return par->codec_id == AV_CODEC_ID_AAC && (channels == 0 || channels >= 8);
}

/** The channelConfigurations from 1 to 7: their layout and a frame of silence at any rate, as FFmpeg's encoder writes it (bitexact). */
static const struct { AVChannelLayout layout; string_view silence; } AAC_CHANNELS[] = {
  { AV_CHANNEL_LAYOUT_MONO, "\x01\x18\x20\x07"sv },
  { AV_CHANNEL_LAYOUT_STEREO, "\x21\x10\x04\x60\x8c\x1c"sv },
  { AV_CHANNEL_LAYOUT_SURROUND, "\x01\x18\x20\x01\x08\x80\x23\x04\x60\xe0"sv },
  { AV_CHANNEL_LAYOUT_4POINT0, "\x01\x18\x20\x01\x08\x80\x23\x04\x60\x03\x18\x20\x07"sv },
  { AV_CHANNEL_LAYOUT_5POINT0_BACK, "\x01\x18\x20\x01\x08\x80\x23\x04\x60\x23\x10\x04\x60\x8c\x1c"sv },
  { AV_CHANNEL_LAYOUT_5POINT1_BACK, "\x01\x18\x20\x01\x08\x80\x23\x04\x60\x23\x10\x04\x60\x8c\x0c\x23\x00\x00\xe0"sv },
  { AV_CHANNEL_LAYOUT_7POINT1, "\x01\x18\x20\x01\x08\x80\x23\x04\x60\x23\x10\x04\x60\x8c\x04\xa2\x00\x8c\x11\x81\x84\x60\x00\x1c"sv },
};
/** 20 ms of it for mono and stereo. */
static constexpr string_view SILENT_OPUS = "\xf8\xff\xfe"sv;

typedef struct MediaInfo {
  std::string formatName;
  std::string mimeType;
  double duration;
  std::string video_mime_type;
  std::string audio_mime_type;
} MediaInfo;

typedef struct IOInfo {
  MediaInfo input;
  MediaInfo output;
} IOInfo;

/** What the colours of a picture mean, each part of it known or not. */
struct Colours {
  AVColorPrimaries primaries = AVCOL_PRI_UNSPECIFIED;
  AVColorTransferCharacteristic transfer = AVCOL_TRC_UNSPECIFIED;
  AVColorSpace matrix = AVCOL_SPC_UNSPECIFIED;

  // ProRes writes 0 for an unknown value. As of FFmpeg 9 this reaches the probe as well as the
  // decoded frame. Zero is a real matrix for RGB in other codecs.
  static Colours known(AVColorPrimaries primaries, AVColorTransferCharacteristic transfer, AVColorSpace matrix) {
    return {
      primaries ? primaries : AVCOL_PRI_UNSPECIFIED,
      transfer ? transfer : AVCOL_TRC_UNSPECIFIED,
      matrix ? matrix : AVCOL_SPC_UNSPECIFIED,
    };
  }
  static Colours of(const AVCodecParameters* par) {
    if (par->codec_id == AV_CODEC_ID_PRORES) return known(par->color_primaries, par->color_trc, par->color_space);
    return { par->color_primaries, par->color_trc, par->color_space };
  }
  static Colours of(const AVFrame* frame) { return known(frame->color_primaries, frame->color_trc, frame->colorspace); }
  Colours or_else(const Colours& other) const {
    return {
      primaries == AVCOL_PRI_UNSPECIFIED ? other.primaries : primaries,
      transfer == AVCOL_TRC_UNSPECIFIED ? other.transfer : transfer,
      matrix == AVCOL_SPC_UNSPECIFIED ? other.matrix : matrix,
    };
  }
  void put(AVCodecParameters* par) const {
    par->color_primaries = primaries;
    par->color_trc = transfer;
    par->color_space = matrix;
  }
};

typedef struct SubtitleFragment {
  int streamIndex = 0;
  bool isHeader = false;
  std::string data;
  std::string codec;
  emscripten::val bytes = emscripten::val::undefined();
  std::string language;
  std::string title;
  int disposition = 0;
  long start = 0;
  long end = 0;
} SubtitleFragment;

typedef struct AudioStream {
  int streamIndex;
  std::string language;
  std::string title;
  int disposition;
} AudioStream;

typedef struct Index {
  double index;
  double timestamp;
  double pos;
} Index;

// The page reads these three numbers together through a Float64Array. Positions can exceed 4 GB.
static_assert(sizeof(Index) == 3 * sizeof(double));

// A vector returned through embind is cloned on the Wasm heap. Hand off the packed
// bytes before any other allocation can detach the view. Native callers use the entries.
#ifdef __EMSCRIPTEN__
using Keyframes = val;
#else
using Keyframes = std::vector<Index>;
#endif

static val output_bytes(const uint8_t* data, size_t size) {
  val bytes(typed_memory_view(size, data));
#ifdef __EMSCRIPTEN__
  return bytes.call<val>("slice");
#else
  return bytes;
#endif
}

static inline std::string subtitle_codec_name(AVCodecID codec_id) {
  const char* name = avcodec_get_name(codec_id);
  return name ? std::string(name) : std::string();
}

static inline bool is_text_subtitle(AVCodecID codec_id) {
  if (codec_id == AV_CODEC_ID_HDMV_TEXT_SUBTITLE || codec_id == AV_CODEC_ID_ARIB_CAPTION || codec_id == AV_CODEC_ID_EIA_608)
    return false;
  const AVCodecDescriptor* desc = avcodec_descriptor_get(codec_id);
  return desc && (desc->props & AV_CODEC_PROP_TEXT_SUB) != 0 && (desc->props & AV_CODEC_PROP_BITMAP_SUB) == 0;
}

static inline void assign_subtitle_bytes(SubtitleFragment& fragment, const uint8_t* data, int size) {
  if (!data || size <= 0) {
#ifdef __EMSCRIPTEN__
    if (!fragment.isHeader) fragment.bytes = output_bytes(nullptr, 0);
#endif
    return;
  }
#ifdef __EMSCRIPTEN__
  fragment.bytes = output_bytes(data, static_cast<size_t>(size));
#else
  fragment.data.assign(reinterpret_cast<const char*>(data), static_cast<size_t>(size));
#endif
}

template<typename T>
static val vector_bytes(const std::vector<T>& values) {
  return output_bytes(reinterpret_cast<const uint8_t*>(values.data()), values.size() * sizeof(T));
}

#ifdef __EMSCRIPTEN__
// A large fragment can have hundreds of packet slices. Resolve the heap view at
// each write, with one JS call and no intermediate embind handle for the slice.
EM_JS(EM_VAL, grow_output, (EM_VAL previous, size_t size), {
  try {
    const bytes = new Uint8Array(size);
    const old = Emval.toValue(previous);
    if (old) bytes.set(old);
    return Emval.toHandle(bytes);
  } catch {
    return Emval.toHandle(undefined);
  }
});

EM_JS(int, copy_payload, (EM_VAL output, const uint8_t* data, size_t size, size_t offset), {
  try {
    Emval.toValue(output).set(HEAPU8.subarray(data, data + size), offset);
    return 1;
  } catch {
    return 0;
  }
});
#endif

// When movenc switches to direct output for mdat, AVIO first flushes the box header.
// The length at its end includes every track. Copy each payload straight to its place
// in the transferable result, before FFmpeg reuses the track buffer.
struct Fragment {
#ifdef __EMSCRIPTEN__
  val bytes = val::undefined();
  size_t used = 0, capacity = 0;

  void clear() {
    bytes = val::undefined();
    used = capacity = 0;
  }

  int append(const uint8_t* data, size_t size, bool before_payload, int64_t trailer) {
    if (size > INT_MAX - used) return AVERROR(ERANGE);
    const size_t end = used + size;
    if (end > capacity) {
      size_t total = end;
      if (before_payload && size >= 8 && AV_RB32(data + size - 4) == MKBETAG('m','d','a','t')) {
        const uint32_t box = AV_RB32(data + size - 8);
        if (box >= 8 && box - 8 <= INT_MAX - end) {
          total += box - 8;
          if (trailer > 0 && trailer <= INT_MAX - total) total += trailer;
        }
      }
      // An init segment or a final trailer can accompany the fragment in the same read.
      // Report failures through AVIO so movenc restores direct mode and drops all packet references.
      val next = val::take_ownership(grow_output(bytes.as_handle(), total));
      if (next.isUndefined()) return AVERROR(ENOMEM);
      bytes = std::move(next);
      capacity = total;
    }
    if (!copy_payload(bytes.as_handle(), data, size, used)) return AVERROR(ENOMEM);
    used = end;
    return size;
  }

  val take() {
    if (!used) return output_bytes(nullptr, 0);
    val result = used == capacity ? bytes : bytes.call<val>("slice", 0, used);
    clear();
    return result;
  }
#else
  std::vector<uint8_t> bytes;
  void clear() { bytes.clear(); }
  int append(const uint8_t* data, size_t size, bool, int64_t) {
    try { bytes.insert(bytes.end(), data, data + size); }
    catch (const bad_alloc&) { return AVERROR(ENOMEM); }
    return size;
  }
  val take() { return vector_bytes(bytes); }
#endif
};

typedef struct Chapter {
  int index;
  double start;
  double end;
  std::string title;
} Chapter;

typedef struct InitResult {
  emscripten::val data;
  // where the attachments of a Matroska file stand, -1 for none
  double attachments_pos = -1;
  std::vector<SubtitleFragment> subtitles;
  std::vector<AudioStream> audio_streams;
  int audio_stream_index;
  IOInfo info;
  Keyframes indexes;
  std::vector<Chapter> chapters;
  val video_extradata;
  double timestamp_offset;
  bool has_audio;
  val video_info;
} InitResult;

typedef struct ReadResult {
  emscripten::val data;
  std::vector<SubtitleFragment> subtitles;
  double offset = 0;
  double pts = 0;
  double duration = 0;
  bool cancelled = false;
  bool finished = false;
  bool backpressure = false;
  unsigned generation = 0;
  uint32_t clamped_audio_dts = 0;
  uint32_t clamped_video_dts = 0;
} ReadResult;

typedef struct ThumbnailReadResult {
  emscripten::val data;
  double offset;
  double pts;
  double duration;
  bool cancelled;
} ThumbnailReadResult;

// everything the thumbnail path needs from a file, none of which involves an output muxer
typedef struct ThumbnailInitResult {
  val video_info;
  double duration;
  std::string video_mime_type;
  val video_extradata;
  Keyframes indexes;
} ThumbnailInitResult;

// `data` is tightly packed RGBA at width * height * 4, ready for an ImageData with no further conversion
typedef struct ThumbnailDecodeResult {
  emscripten::val data;
  int width;
  int height;
  double pts;
  double duration;
  bool cancelled;
} ThumbnailDecodeResult;

class Remuxer {
public:
  AVIOContext* input_avio_context = nullptr;
  AVIOContext* output_avio_context = nullptr;
  AVFormatContext* output_format_context = nullptr;
  AVFormatContext* input_format_context = nullptr;

  const AVCodec *audio_avc = nullptr;
  AVStream *audio_avs = nullptr;
  AVCodecContext *audio_avcc = nullptr;
  int audio_index = -1;

  bool software = false;
  // the sound is the mp4's only track: the pictures are decoded beside it in software mode, or dropped
  bool sound_alone = false;
  Colours container_colours;
  unsigned generation = 0;
  AVFrame* video_frame = nullptr;
  /** Pictures before this are not handed out: the target of the last seek, or the keyframe the decoder went on from. 0 once one came. */
  double seek_ms = 0;
  /** The last picture before the target of a seek. It is on there when the next one comes later or none does. */
  AVFrame* earlier_frame = nullptr;
  double earlier_ms = 0;
  /** Whether the decoder went on from a keyframe and has handed out no picture since. */
  bool jumped = false;
  /** The latest time among the video packets read since the last seek, and the latest place in the file. */
  double newest_ms = -INFINITY;
  double newest_pos = 0;
  /** The milliseconds of work for a late packet, and how much further in the film a packet is, on average. */
  double cost = 0;
  double step = 40;
  /** Whether a picture that is marked as needed by no other one may be needed all the same, so none is left out. */
  bool keep_all = false;
  double next_frame_ms = 0;
  double fps = 0;
  bool demux_eof = false;

  struct FreePacket {
    void operator()(AVPacket* pkt) const { av_packet_free(&pkt); }
  };
  using Packet = unique_ptr<AVPacket, FreePacket>;
  struct PacketQueue {
    deque<Packet> packets;
    size_t bytes = 0;

    static size_t size(const AVPacket* pkt) {
      size_t n = sizeof(*pkt) + pkt->size;
      for (int i = 0; i < pkt->side_data_elems; ++i) n += pkt->side_data[i].size;
      return n;
    }

    // An empty queue takes any packet, so that even one over the limit reaches its reader.
    bool push(Packet& pkt, size_t limit) {
      size_t n = size(pkt.get());
      if (!packets.empty() && (bytes + n > limit || packets.size() >= 16384)) return false;
      packets.push_back(std::move(pkt));
      bytes += n;
      return true;
    }

    AVPacket* pop() {
      AVPacket* pkt = packets.front().release();
      packets.pop_front();
      bytes -= size(pkt);
      return pkt;
    }
  };
  static constexpr size_t QUEUE_BYTES = 32 * 1024 * 1024;
  /** For pictures that last less than a second, since the sound beside them is all that a player has in hand, and for the search for a keyframe. */
  static constexpr size_t MOST_QUEUE_BYTES = 4 * QUEUE_BYTES;
  PacketQueue video_packets, audio_packets;
  Packet blocked_packet;
  /** Whether this film is known to have sound that lies ahead of its pictures. */
  bool sound_ahead = false;
  /** What find_sound() leaves to read_packet() where the reader is. */
  struct Place {
    bool searched = false;
    /** The packets it has read. */
    deque<Packet> packets;
    /** Where the keyframe lies in the file up to which pictures are left out, and sound before `sound_from`. -1 for none. */
    int64_t keyframe = -1;
    double sound_from = 0;
  } place;

  // The streaming decoder and thumbnailer each own a separate Remuxer instance.
  const AVCodec *video_decoder_avc = nullptr;
  AVCodecContext *video_decoder_avcc = nullptr;
  SwsContext *thumbnail_sws = nullptr;
  SwsContext *layout_context = nullptr;
  std::vector<uint8_t> thumbnail_vector;

  // only ever aac_adtstoasc, and only for an input that hands over ADTS; null the rest of the time
  AVBSFContext *audio_bsf = nullptr;

  const AVCodec *audio_decoder_avc = nullptr;
  AVCodecContext *audio_decoder_avcc = nullptr;
  AVFrame *audio_input_frame = nullptr;
  AVFrame *audio_output_frame = nullptr;
  Packet encoded_packet;
  bool needs_audio_transcoding = false;

  // A decoder's output format is its own business: pcm arrives packed 16 bit, wavpack planar 16, truehd
  // packed 32, vorbis planar float, and every one of them at whatever frame size that codec uses. The aac
  // encoder takes planar float at exactly 1024 samples. The resampler converts the format, the layout and
  // the rate; the fifo regroups the frame size. Between them there is no arithmetic left to get wrong.
  SwrContext *audio_resampler = nullptr;
  AVAudioFifo *audio_fifo = nullptr;
  // what the resampler was last configured to accept, so a frame that does not match rebuilds it
  int resampler_in_format = AV_SAMPLE_FMT_NONE;
  int resampler_in_rate = 0;
  AVChannelLayout resampler_in_layout = {};
  // standard AAC frame; codecpar->frame_size and audio_output_frame->nb_samples both follow this
  int aac_frame_size = 1024;
  int64_t next_audio_pts = 0;
  bool audio_pts_initialized = false;

  int64_t last_video_dts = AV_NOPTS_VALUE;
  int64_t last_audio_dts = AV_NOPTS_VALUE;
  uint32_t total_clamped_audio_dts = 0;
  uint32_t total_clamped_video_dts = 0;

  int64_t input_length = 0;

  int buffer_size;
  int video_stream_index = -1;
  int number_of_streams = 0;
  // input stream index -> output stream index; -1 excludes the stream from the mp4 output (subtitles, attachments, non-selected audio) and drops its packets
  int* streams_list = nullptr;

  // AV_TIME_BASE units. mpegts timestamps start wherever the broadcast's clock happened to be, commonly a
  // second or so in and legitimately anywhere at all, so every timestamp leaving this class is reported
  // relative to the video stream's own start. Matroska and mp4 already start at zero, where this is 0 and
  // changes nothing.
  int64_t start_time_offset = 0;
  // Where the last block of a recording begins that names no length, from 0 and in AV_TIME_BASE units.
  int64_t last_block = 0;
  double duration = 0;
  double pts = 0;
  int64_t pos = 0;

  /**
   * How much media one output fragment may cover, in seconds.
   *
   * With frag_keyframe a fragment WAS a GOP, so a file whose keyframes are ten seconds apart made a
   * seek wait through ten seconds of muxing to get anything back, however little of it was wanted.
   *
   * Measured over twelve seeks of a 1080p HEVC file whose keyframes average 2.84s apart, against the
   * same file at GOP fragments: 258ms median and 288ms mean before, 227ms and 264ms after. A file
   * already keyframed every two seconds barely moves, 191ms to 179ms, which is the point: this
   * removes the overshoot past what a seek needs, and a short GOP never had any.
   *
   * The rest of a seek is not overshoot and this cannot touch it. A seek has to mux from the keyframe
   * to the target plus the runway the caller builds, and at roughly 33ms per second of media that is
   * most of what remains.
   *
   * Not smaller than one second without a reason: every fragment carries a moof header and the pump
   * reads one per call, so halving this doubles the round trips. 0.5s measured no better.
   */
  static constexpr double FRAGMENT_SECONDS = 1.0;

  /** The same for sound read on its own, past the first seconds after a seek: about a GOP, for as few round trips. */
  static constexpr double SOUND_FRAGMENT_SECONDS = 10.0;

  /**
   * How late a picture may come before the decoder looks for a keyframe to go on from. Simulated on computers that take two
   * and three times as long as the film lasts: with a keyframe every second, 600 ms showed fewer pictures, about twice as
   * late, and 150 ms about as many. With one every ten seconds it made no difference.
   */
  static constexpr double LATE_MS = 300;
  /** After this much work a decoder that follows the sound hands over what it has, and hears where the sound is now. */
  static constexpr double BUSY_MS = 40;
  /**
   * How many packets the decoder has refused. They may only be damaged, or wait for the next keyframe, but a film that ends
   * without a picture, or has none after 300 of them, counts as one that it cannot decode. Below 0 once there was a picture.
   */
  int refusals = 0;

  /* The fragment being written. frag_custom leaves it to this class to decide where one ends. */
  bool frag_open = false;
  double frag_pts = 0;
  int64_t frag_pos = 0;
  double frag_seconds = 0;
  /** How much of that nobody sees: pictures that are stored for seconds longer than they are shown. */
  double frag_unseen = 0;
  int64_t frag_max_pts = AV_NOPTS_VALUE;
  struct PendingVideo {
    AVPacket* packet = nullptr;
    double pts = 0;
    int64_t pos = 0;
    double seconds = 0;
    AVRational time_base = { 0, 1 };

    void reset() {
      av_packet_free(&packet);
      pts = 0;
      pos = 0;
      seconds = 0;
      time_base = { 0, 1 };
    }
  };
  PendingVideo pending_video;
  static constexpr size_t MAX_UNSET_VIDEO_DTS = 16;
  struct QueuedVideo {
    AVPacket* packet = nullptr;
    double seconds = 0;
    int64_t pos = 0;
    AVRational out_time_base = { 0, 1 };
    AVRational avg_frame_rate = { 0, 1 };
    AVRational r_frame_rate = { 0, 1 };
  };
  // Matroska leaves DTS unset on the first has_b_frames packets after a seek into an open HEVC group, then emits
  // lower DTSs for the leading RASL pictures that follow. Buffer those unset packets until the first packet with
  // a DTS arrives so we can backfill strictly increasing DTSs below it instead of letting movenc guess too high.
  std::deque<QueuedVideo> unset_video_dts;
  std::deque<QueuedVideo> ready_video;
  /**
   * A clip that was cut without encoding still has every picture from the keyframe before the cut on, marked as not to be seen, and as many
   * behind its end as the last ones need. A browser drops what lies before 0, and with that keyframe all up to the next one. So the unseen
   * pictures wait here for the first that is seen, and each of them lasts an instant right before it. A recording can begin with a keyframe
   * that is stored before pictures shown earlier, which need ones from before the recording: those are as good as unseen.
   */
  std::deque<QueuedVideo> cut_video;
  size_t cut_video_bytes = 0;
  /** Since the start or the last seek, in the time base of the output. */
  int64_t first_keyframe = AV_NOPTS_VALUE;
  /** Of the pictures that wait, in the time base of the output. INT64_MAX as long as all of them are unseen. */
  int64_t first_seen = INT64_MAX;
  /** Where that one was put, in seconds of the content. A player has to start there to show it. */
  double seen_from = -INFINITY;
  /** Where the only keyframe is minutes before the cut, a browser would not take them all. */
  static constexpr size_t MAX_CUT_VIDEO_BYTES = 32 << 20;
  /** In microseconds, how long each of them lasts. */
  static constexpr int64_t INSTANT = 10;
  /** In microseconds, from the first of them to the one that is seen. Chrome leaves out a picture within 1 ms of another. */
  static constexpr int64_t APART = 2000;
  Packet pending_audio;

  /**
   * Chrome plays sound by its length, whatever the times of its packets say, and the encoder counts the same way. So where
   * some is missing, what comes after it would be early, and silence takes its place, from this many seconds on.
   */
  static constexpr double SHORTEST_HOLE = 0.07;
  /** The same for Windows Media, whose decoders are up to three frames late: 160 ms after a jump in healthy films. */
  static constexpr double SHORTEST_WMA_HOLE = 0.25;
  /** A clock that jumps further ahead is that of another recording, joined to this one. The sound goes on without a break. */
  static constexpr double LONGEST_HOLE = 600;
  /** What follows a hole waits until this many seconds of sound agree that it is one. A packet with a wrong time is none. */
  static constexpr double HOLE_PROOF = 1;
  /**
   * Sound and pictures that break off together, and are back together more than this many seconds later: two recordings were joined, and
   * the clock jumps between them. Nothing has to stay in time there, so the gap stays empty, for a player to go over. It knows the gap by
   * a packet of each track that lasts as long, in one piece or in two that follow each other.
   */
  static constexpr double JOIN = 3;
  /** The last stretch of that length without a picture, and the newest picture so far, in seconds of the content. */
  double unseen_from = 0, unseen_until = 0, newest_picture = -INFINITY;
  std::deque<Packet> waiting_audio;
  /** Where the sound written so far ends by its length, in seconds of the content. INFINITY before the first of it. */
  double audio_end = INFINITY;
  /** By how much the sound written so far ends later than its times say, from the least to the most over these last seconds. */
  struct Lateness { double least = INFINITY, most = -INFINITY, seconds = 0; } lateness;
  /** Where the viewer is at the start of the film or after a seek, in seconds of the content. */
  double heard_from = 0;
  /** What the init segment says about AAC. All of the sound has to be like that. */
  AacConfig header_aac;
  int header_rate = 0;
  bool after_copied_audio = false;
  /** Where in the file the newest sound comes from. The packets that the encoder makes of it do not say. */
  int64_t audio_pos = 0;

  /**
   * How far past a seek target, or the start of the file, fragments are cut every FRAGMENT_SECONDS, in
   * seconds. After that they end on keyframes, and none covers more than LONGEST_FRAGMENT_SECONDS.
   *
   * Short fragments everywhere cost more than they save. Measured over 60s of continuous reading, one
   * second fragments took 58 worker round trips and 1705ms where GOP fragments took 13 and 1489ms.
   *
   * Wide enough to cover what a seek actually reads: the distance back to the keyframe plus the
   * runway the caller builds before it moves the playhead.
   *
   * The start of a file waits for its first fragment just as a seek does. Over 50 Mb/s, a film of
   * 7.4 Mb/s with a keyframe every ten seconds showed its first picture after 2.0s, and after 0.7s cut
   * this way.
   */
  static constexpr double SEEK_FRAGMENT_WINDOW = 12.0;
  /**
   * The most one fragment covers outside that window, in seconds, however far apart the keyframes are.
   * A caller gets nothing before a fragment is complete, so on a line not much faster than the film, ten
   * seconds in one fragment came after what was loaded had run out, and playback stopped.
   */
  static constexpr double LONGEST_FRAGMENT_SECONDS = 3.0;
  /** Media time up to which the window above applies, or negative before the file is opened. */
  double cut_on_length_until = -1;

  /* The fragment closed during this read, which is the one being reported. */
  bool frag_closed = false;
  double closed_pts = 0;
  int64_t closed_pos = 0;
  double closed_seconds = 0;

  std::string video_mime_type;
  std::string audio_mime_type;

  // Set on entry to av_write_trailer so its writes can reserve the final index.
  bool output_finalized = false;
  int64_t header_bytes = 0;
  Fragment output;
  std::vector<SubtitleFragment> subtitles;
  std::vector<AudioStream> audio_streams;
  int selected_audio_index = -1;

  emscripten::val read_data_function = val::undefined();

  AVPacket* packet = nullptr;
  bool wrote = false;

  /** names from `audio_passthrough_name` that the caller's browser will accept in an mp4 */
  std::set<std::string> browser_audio_codecs;
  /** set between write_header and the delayed moov finishing in avio_write_data_type */
  bool header_pending = false;

  /**
   * Every timestamp written is content time plus this, so nothing is negative: a B-frame stream's first decode times
   * and an audio track's priming sit before 0. `init()` reports minus it as the SourceBuffer's timestampOffset.
   */
  static constexpr int OUTPUT_TS_OFFSET_SECONDS = 10;

  /** audio reaches the browser untouched only if the muxer can carry it AND the browser can decode it */
  bool audio_passthrough_ok(const AVCodecParameters* par) const {
    const char* name = audio_passthrough_name(par->codec_id);
    // Opus in CAF comes without the header that mp4 needs
    if (par->codec_id == AV_CODEC_ID_OPUS && par->extradata_size < 19) return false;
    // no mp4 can name the lower rates of AC-3, which old RealMedia films have
    if (par->codec_id == AV_CODEC_ID_AC3 && par->sample_rate < 32000) return false;
    // what an mp4 has to say about these is in their first frame, and an empty track has none
    if ((par->codec_id == AV_CODEC_ID_AC3 || par->codec_id == AV_CODEC_ID_EAC3) && par->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) return false;
    return name && browser_audio_codecs.count(name) > 0 && !chrome_refuses_aac_layout(par);
  }

  // Everything else audio, from dts through vorbis, mp3, wma and raw pcm, re-encodes to aac rather than
  // being dropped. Video has no equivalent: re-encoding it is far too expensive to do live.
  bool needs_transcoding_to_aac(const AVCodecParameters* par) const {
    return !audio_passthrough_ok(par)
      && avcodec_find_decoder(par->codec_id) != nullptr
      && avcodec_find_encoder(AV_CODEC_ID_AAC) != nullptr;
  }

  /** ac3 and eac3 fill their mp4 sample entry from the first packet, so the moov cannot be written yet */
  bool needs_delayed_moov() const {
    if (!output_format_context) return false;
    for (unsigned int i = 0; i < output_format_context->nb_streams; i++) {
      const AVCodecID id = output_format_context->streams[i]->codecpar->codec_id;
      if (id == AV_CODEC_ID_AC3 || id == AV_CODEC_ID_EAC3) return true;
    }
    return false;
  }

  Remuxer(emscripten::val options) {
    const string video = options["video"].as<string>();
    software = video == "software";
    sound_alone = software || video == "none";
    input_length = options["length"].as<double>();
    buffer_size = options["bufferSize"].as<int>();
    selected_audio_index = options["audioStreamIndex"].isUndefined() ? -1 : options["audioStreamIndex"].as<int>();
    /*
     * No list means the set every build passed through before the browser was asked.
     *
     * The fallback NARROWS rather than widens: handing a browser a codec it cannot decode fails as silent
     * audio rather than as an error, which is far worse than a transcode that was not needed.
     */
    emscripten::val codecs = options["audioCodecs"];
    if (codecs.isUndefined() || codecs.isNull()) {
      browser_audio_codecs = { "aac", "opus", "flac" };
    } else {
      const int count = codecs["length"].as<int>();
      for (int i = 0; i < count; i++) browser_audio_codecs.insert(codecs[i].as<std::string>());
    }
  }

  ~Remuxer() {
    destroy();
  }

  // Takes effect on the next seek, which rebuilds the stream mapping.
  void set_audio_stream_index(int index) {
    selected_audio_index = index;
  }

  /**
   * Whether the mp4 output can carry this audio at all.
   *
   * Handed a codec it cannot write, avformat_write_header fails, and an audio track the muxer will not take
   * is dropped from the output instead: the file then plays video only, which is worth far more than it not
   * playing at all. Almost nothing reaches this now that everything with a decoder re-encodes to aac; it is
   * the codecs this build carries no decoder for that end up here.
   */
  bool output_accepts_audio(const AVCodecParameters* par) {
    return audio_passthrough_ok(par) || needs_transcoding_to_aac(par);
  }

  std::string parse_mp4a_mime_type(AVCodecParameters* in_codecpar) {
    switch (in_codecpar->profile) {
      case AV_PROFILE_AAC_LOW:  return "mp4a.40.2";   // AAC-LC
      case AV_PROFILE_AAC_HE:   return "mp4a.40.5";   // HE-AAC / AAC+ (SBR)
      case AV_PROFILE_AAC_HE_V2:return "mp4a.40.29";  // HE-AAC v2 (SBR+PS)
      case AV_PROFILE_AAC_LD:   return "mp4a.40.23";  // AAC-LD
      case AV_PROFILE_AAC_ELD:  return "mp4a.40.39";  // AAC-ELD
      // AAC-LC, rather than a string no browser accepts. A profile lavf could not work out is not a
      // reason to make the whole file unplayable, and it is what all but a rounding error of files carry.
      default:                  return "mp4a.40.2";
    }
  }

  /**
   * The name a browser knows this audio by, in a `codecs=` string.
   *
   * Only reached for the passthrough codecs: anything transcoded is aac by definition and is named at the
   * point the transcode is decided, since its input profile says nothing about the output.
   */
  std::string parse_audio_mime_type(AVCodecParameters* in_codecpar) {
    switch (in_codecpar->codec_id) {
      case AV_CODEC_ID_AAC:  return parse_mp4a_mime_type(in_codecpar);
      case AV_CODEC_ID_OPUS: return "opus";
      case AV_CODEC_ID_FLAC: return "flac";
      case AV_CODEC_ID_EAC3: return "ec-3";
      case AV_CODEC_ID_AC3:  return "ac-3";
      default:               return "";
    }
  }

  /**
   * The start of the first NAL of `nal_type` in Annex-B extradata, or nullptr.
   *
   * mp4 stores h264/hevc parameter sets as a length-prefixed avcC/hvcC record, which is what
   * extradata[0] == 1 marks. Every other container stores them as raw Annex-B: start code, NAL, start
   * code, NAL. movenc converts that form itself when muxing, but the codec string has to be built before
   * the first packet is written, so the profile and level get read out of the SPS directly.
   */
  static const uint8_t* find_annexb_nal(const uint8_t* data, int size, int nal_type, bool is_hevc, int* out_size) {
    for (int i = 0; i + 3 < size; i++) {
      if (data[i] != 0 || data[i + 1] != 0) continue;
      int start;
      if (data[i + 2] == 1) start = i + 3;
      else if (data[i + 2] == 0 && i + 4 < size && data[i + 3] == 1) start = i + 4;
      else continue;

      int type = is_hevc ? ((data[start] >> 1) & 0x3F) : (data[start] & 0x1F);
      if (type != nal_type) continue;

      // the payload runs to the next start code, or to the end
      int end = size;
      for (int j = start; j + 2 < size; j++) {
        if (data[j] == 0 && data[j + 1] == 0 && (data[j + 2] == 1 || (data[j + 2] == 0 && j + 3 < size && data[j + 3] == 1))) {
          end = j;
          break;
        }
      }
      *out_size = end - start;
      return data + start;
    }
    return nullptr;
  }

  /**
   * Annex-B payload with emulation prevention bytes removed.
   *
   * A NAL cannot contain 00 00 00/01/02/03, so an encoder writing three zero bytes inserts 00 00 03 and
   * the reader drops the 03. The hevc profile_tier_level is mostly reserved zeros, so this fires on real
   * streams routinely rather than as an edge case: skipping it shifts general_level_idc by a byte.
   */
  std::vector<uint8_t> strip_emulation_prevention(const uint8_t* data, int size, int limit) {
    std::vector<uint8_t> out;
    out.reserve(limit);
    int zeros = 0;
    for (int i = 0; i < size && (int)out.size() < limit; i++) {
      if (zeros == 2 && data[i] == 3) { zeros = 0; continue; }
      zeros = data[i] == 0 ? zeros + 1 : 0;
      out.push_back(data[i]);
    }
    return out;
  }

  std::string parse_h264_mime_type(AVCodecParameters *in_codecpar) {
    auto extradata = in_codecpar->extradata;
    auto extradata_size = in_codecpar->extradata_size;
    char mime_type[50];

    if (!extradata || extradata_size < 4) {
      printf("Invalid extradata.\n");
      return "";
    }

    uint8_t profile, constraints, level;

    if (extradata[0] == 1) {
      // https://github.com/gpac/mp4box.js/blob/a8f4cd883b8221bedef1da8c6d5979c2ab9632a8/src/parsing/avcC.js#L6
      profile = extradata[1];
      constraints = extradata[2];
      level = extradata[3];
    } else {
      int sps_size = 0;
      const uint8_t* sps = find_annexb_nal(extradata, extradata_size, 7, false, &sps_size);
      if (!sps || sps_size < 4) {
        printf("No h264 SPS in Annex-B extradata.\n");
        return "";
      }
      // profile_idc, constraint flags and level_idc are the three bytes straight after the NAL header, so
      // no emulation prevention can have intervened yet
      profile = sps[1];
      constraints = sps[2];
      level = sps[3];
    }

    sprintf(mime_type, "avc1.%02x%02x%02x", profile, constraints, level);
    return mime_type;
  }

  std::string parse_h265_mime_type(AVCodecParameters *in_codecpar) {
    auto extradata = in_codecpar->extradata;
    auto extradata_size = in_codecpar->extradata_size;
    char mime_type[50];

    if (!extradata || extradata_size < 13) {
      printf("Invalid extradata.\n");
      return "";
    }

    // profile_tier_level occupies hvcC bytes 1..12, and in an Annex-B SPS it occupies the twelve bytes
    // straight after sps_video_parameter_set_id/max_sub_layers/temporal_id_nesting. Same fields, same
    // order, so one parser reads both once the Annex-B copy is lined up at the same offset.
    std::vector<uint8_t> annexb;
    if (extradata[0] != 1) {
      int sps_size = 0;
      const uint8_t* sps = find_annexb_nal(extradata, extradata_size, 33, true, &sps_size);
      if (!sps || sps_size < 15) {
        printf("No hevc SPS in Annex-B extradata.\n");
        return "";
      }
      // 2 byte NAL header, then one byte of ids; that ids byte lands where hvcC keeps configurationVersion,
      // which this parser reads only to tell the two forms apart and never again
      annexb = strip_emulation_prevention(sps + 2, sps_size - 2, 13);
      if (annexb.size() < 13) {
        printf("Truncated hevc SPS.\n");
        return "";
      }
      extradata = annexb.data();
      extradata_size = annexb.size();
    }

    // https://github.com/gpac/mp4box.js/blob/a8f4cd883b8221bedef1da8c6d5979c2ab9632a8/src/parsing/hvcC.js
    // https://github.com/gpac/mp4box.js/blob/a8f4cd883b8221bedef1da8c6d5979c2ab9632a8/src/box-codecs.js#L106
    // https://github.com/paulhiggs/codec-string/blob/ab2e7869f1d9207b24cfd29031b79d7abf164a5e/src/decode-hevc.js
    uint8_t multi = extradata[1];
    uint8_t general_profile_space = multi >> 6;
    uint8_t general_tier_flag = (multi & 0x20) >> 5;
    uint8_t general_profile_idc = (multi & 0x1F);
    uint32_t general_profile_compatibility_flags = extradata[2] << 24 | extradata[3] << 16 | extradata[4] << 8 | extradata[5];
    uint8_t general_constraint_indicator_flags = extradata[6];
    uint8_t general_level_idc = extradata[12];

    auto general_profile_space_str =
      general_profile_space == 0 ? "" :
      general_profile_space == 1 ? "A" :
      general_profile_space == 2 ? "B" :
      "C";

    uint8_t reversed = 0;
    for (int i=0; i<32; i++) {
      reversed |= general_profile_compatibility_flags & 1;
      if (i==31) break;
      reversed <<= 1;
      general_profile_compatibility_flags >>=1;
    }
    uint8_t general_profile_compatibility_reversed = reversed;

    auto general_tier_flag_str =
      general_tier_flag == 0
        ? "L"
        : "H";

    // the compatibility flags are hex: a RExt stream is hev1.4.10, and no browser knows hev1.4.16
    sprintf(
      mime_type, "hev1.%s%d.%x.%s%d.%02x",
      general_profile_space_str,
      general_profile_idc,
      general_profile_compatibility_reversed,
      general_tier_flag_str,
      general_level_idc,
      general_constraint_indicator_flags
    );
    return mime_type;
  }

  /**
   * vp09.PP.LL.DD: profile, level, bit depth.
   *
   * The level is the one field no container hands over. Matroska stores none, so codecpar->level comes back
   * unset, and vp9 carries no in-band sequence header to read one out of either. It is instead a function
   * of the picture size and rate, which is what this table encodes, straight from the VP9 spec's level
   * definitions. A level that overstates the stream is harmless, since a decoder at level N handles
   * everything below it; a level Chrome does not recognise as a level at all is not, so this rounds up to
   * a real one rather than computing a plausible number.
   */
  std::string parse_vp9_mime_type(AVCodecParameters* in_codecpar, AVRational frame_rate) {
    struct VP9Level { int level; int64_t sample_rate; int64_t picture_size; int dimension; };
    static const VP9Level levels[] = {
      { 10,        829440,    36864,   512 },
      { 11,       2764800,    73728,   768 },
      { 20,       4608000,   122880,   960 },
      { 21,       9216000,   245760,  1344 },
      { 30,      20736000,   552960,  2048 },
      { 31,      36864000,   983040,  2752 },
      { 40,      83558400,  2228224,  4160 },
      { 41,     160432128,  2228224,  4160 },
      { 50,     311951360,  8912896,  8384 },
      { 51,     588251136,  8912896,  8384 },
      { 52,    1176502272,  8912896,  8384 },
      { 60,    1176502272, 35651584, 16832 },
      { 61,    2353004544, 35651584, 16832 },
      { 62,    4706009088, 35651584, 16832 },
    };

    int width = in_codecpar->width > 0 ? in_codecpar->width : 1920;
    int height = in_codecpar->height > 0 ? in_codecpar->height : 1080;
    double fps = frame_rate.den > 0 ? av_q2d(frame_rate) : 30.0;
    if (fps <= 0 || fps > 1000) fps = 30.0;

    int64_t picture_size = (int64_t)width * height;
    int64_t sample_rate = (int64_t)(picture_size * fps);
    int dimension = width > height ? width : height;

    int level = in_codecpar->level;
    // -99 is lavf's "unset", and matroska sets nothing, so this is the normal path rather than a fallback
    if (level <= 0) {
      level = levels[sizeof(levels) / sizeof(levels[0]) - 1].level;
      for (const auto& candidate : levels) {
        if (candidate.sample_rate >= sample_rate && candidate.picture_size >= picture_size && candidate.dimension >= dimension) {
          level = candidate.level;
          break;
        }
      }
    }

    int bit_depth = 8;
    const AVPixFmtDescriptor* descriptor = av_pix_fmt_desc_get((AVPixelFormat)in_codecpar->format);
    if (descriptor && descriptor->comp[0].depth > 0) bit_depth = descriptor->comp[0].depth;

    int profile = in_codecpar->profile;
    if (profile < 0 || profile > 3) profile = 0;

    char mime_type[50];
    sprintf(mime_type, "vp09.%02d.%02d.%02d", profile, level, bit_depth);
    return mime_type;
  }

  /**
   * av01.P.LLT.DD: profile, level, tier, bit depth.
   *
   * Every field comes out of the AV1CodecConfigurationRecord, which is what both matroska's CodecPrivate
   * and mp4's av1C box hold verbatim, so unlike vp9 there is nothing to derive.
   */
  std::string parse_av1_mime_type(AVCodecParameters* in_codecpar) {
    auto extradata = in_codecpar->extradata;
    if (!extradata || in_codecpar->extradata_size < 4 || (extradata[0] & 0x80) == 0) {
      printf("Invalid av1 configuration record.\n");
      return "";
    }

    uint8_t seq_profile = (extradata[1] >> 5) & 0x07;
    uint8_t seq_level_idx = extradata[1] & 0x1F;
    uint8_t seq_tier = (extradata[2] >> 7) & 0x01;
    uint8_t high_bitdepth = (extradata[2] >> 6) & 0x01;
    uint8_t twelve_bit = (extradata[2] >> 5) & 0x01;

    int bit_depth = seq_profile == 2 && high_bitdepth ? (twelve_bit ? 12 : 10) : (high_bitdepth ? 10 : 8);

    char mime_type[50];
    sprintf(mime_type, "av01.%d.%02d%c.%02d", seq_profile, seq_level_idx, seq_tier ? 'H' : 'M', bit_depth);
    return mime_type;
  }

  int fill_stream_info(AVStream *avs, const AVCodec **avc, AVCodecContext **avcc) {
    *avc = avcodec_find_decoder(avs->codecpar->codec_id);
    if (!*avc) {
        printf("failed to find the codec\n"); return -1;
    }

    *avcc = avcodec_alloc_context3(*avc);
    if (!*avcc) {
        printf("failed to alloc memory for codec context\n"); return -1;
    }

    if (avcodec_parameters_to_context(*avcc, avs->codecpar) < 0) {
        printf("failed to fill codec context\n"); return -1;
    }

    (*avcc)->pkt_timebase = avs->time_base;
    if (avcodec_open2(*avcc, *avc, NULL) < 0) {
        printf("failed to open codec\n"); return -1;
    }
    return 0;
  }

  int prepare_audio_encoder(){
    if (!needs_audio_transcoding) {
        return 0;
    }

    audio_avc = avcodec_find_encoder_by_name("aac");
    if (!audio_avc) {
        printf("could not find AAC encoder\n");
        return -1;
    }

    audio_avcc = avcodec_alloc_context3(audio_avc);
    if (!audio_avcc) {
        printf("could not allocate memory for codec context\n");
        return -1;
    }

    if (header_aac.writable()) {
        audio_avcc->ch_layout = AAC_CHANNELS[header_aac.channels - 1].layout;
        audio_avcc->sample_rate = header_aac.rate;
    } else {
        const int input_channels = audio_decoder_avcc->ch_layout.nb_channels;
        av_channel_layout_default(&audio_avcc->ch_layout, input_channels == 1 ? 1 : 2);
        audio_avcc->sample_rate = encoder_sample_rate(audio_decoder_avcc->sample_rate);
    }
    // the AAC encoder takes float planar input only
    audio_avcc->sample_fmt = AV_SAMPLE_FMT_FLTP;
    audio_avcc->bit_rate = 196000;
    audio_avcc->time_base = (AVRational){1, audio_avcc->sample_rate};
    audio_avcc->strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL;

    if (avcodec_open2(audio_avcc, audio_avc, NULL) < 0) {
        printf("could not open AAC encoder\n");
        return -1;
    }

    audio_output_frame->format = audio_avcc->sample_fmt;
    audio_output_frame->ch_layout = audio_avcc->ch_layout;
    audio_output_frame->sample_rate = audio_avcc->sample_rate;
    audio_output_frame->nb_samples = aac_frame_size;

    if (av_frame_get_buffer(audio_output_frame, 0) < 0) {
        printf("Could not allocate audio output frame buffer\n");
        return -1;
    }

    encoded_packet.reset(av_packet_alloc());
    if (!encoded_packet) throw bad_alloc();
    audio_fifo = av_audio_fifo_alloc(audio_avcc->sample_fmt, audio_avcc->ch_layout.nb_channels, aac_frame_size * 4);
    if (!audio_fifo) {
        printf("could not allocate the audio fifo\n");
        return -1;
    }

    return 0;
  }

  /**
   * The nearest rate the aac encoder actually supports.
   *
   * avcodec_open2 refuses a rate outside the encoder's list, and a codec is free to use one: 37800 and
   * 18900 turn up in LPCM off optical media. Refusing to open left the transcode flag set with no encoder
   * behind it, so resampling to a rate that opens is the difference between audio and a null dereference.
   */
  int encoder_sample_rate(int rate) {
    if (rate <= 0) return 48000;
    const void* rates = nullptr;
    if (!audio_avc || avcodec_get_supported_config(nullptr, audio_avc, AV_CODEC_CONFIG_SAMPLE_RATE,
                                                   0, &rates, nullptr) < 0 || !rates) return rate;
    const auto* supported = static_cast<const int*>(rates);

    int best = 0;
    for (int i = 0; supported[i]; i++) {
      if (supported[i] == rate) return rate;
      if (!best || abs(supported[i] - rate) < abs(best - rate)) best = supported[i];
    }
    return best ? best : rate;
  }

  int send_audio_frame_to_encoder(AVFrame *frame, AVStream *out_stream) {
    AVPacket *output_packet = encoded_packet.get();
    int response = avcodec_send_frame(audio_avcc, frame);

    while (response >= 0) {
      response = avcodec_receive_packet(audio_avcc, output_packet);
      if (response == AVERROR(EAGAIN) || response == AVERROR_EOF) {
        break;
      } else if (response < 0) {
        printf("Error while receiving packet from encoder: %s\n", av_err2str(response));
        return -1;
      }

      // an encoder's first packet lies before its sound, where copied sound is already
      if (after_copied_audio) {
        after_copied_audio = false;
        av_packet_unref(output_packet);
        continue;
      }

      output_packet->stream_index = streams_list[audio_index];
      av_packet_rescale_ts(output_packet, audio_avcc->time_base, out_stream->time_base);

      if (sound_alone) account_audio(output_packet);
      response = write_packet(output_packet);
      if (response != 0) {
          printf("Error %d while writing encoded packet: %s\n", response, av_err2str(response));
          return -1;
      }
    }
    return 0;
  }

  /**
   * A resampler that accepts this frame, building or rebuilding one if the last does not.
   *
   * Configured from the frame rather than from the decoder context, because the context describes what
   * the container claimed before anything was decoded and the frame describes what actually came out. No
   * fixture here needs the difference, so this is a guard rather than a fix: a stream that changes format
   * partway through rebuilds instead of failing every convert from that point on.
   */
  int ensure_resampler(const AVFrame* frame) {
    if (audio_resampler
        && resampler_in_format == frame->format
        && resampler_in_rate == frame->sample_rate
        && av_channel_layout_compare(&resampler_in_layout, &frame->ch_layout) == 0) {
      return 0;
    }

    swr_free(&audio_resampler);
    av_channel_layout_uninit(&resampler_in_layout);

    if (swr_alloc_set_opts2(
          &audio_resampler,
          &audio_avcc->ch_layout, audio_avcc->sample_fmt, audio_avcc->sample_rate,
          &frame->ch_layout, (AVSampleFormat)frame->format, frame->sample_rate,
          0, nullptr
        ) < 0 || swr_init(audio_resampler) < 0) {
      printf("Could not open the audio resampler\n");
      swr_free(&audio_resampler);
      return -1;
    }

    resampler_in_format = frame->format;
    resampler_in_rate = frame->sample_rate;
    av_channel_layout_copy(&resampler_in_layout, &frame->ch_layout);
    return 0;
  }

  int encode_audio(AVFrame *input_frame, AVStream *out_stream) {
    // A decoder may hand back a channel count with no layout attached, and raw pcm routinely does.
    // swr_init resolves that to the default layout for the count, after which the resampler's own
    // configuration no longer matches the frames being fed to it and every convert fails with "Input
    // changed". Naming the layout here keeps the two the same.
    if (input_frame && input_frame->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) {
        av_channel_layout_default(&input_frame->ch_layout, input_frame->ch_layout.nb_channels);
    }

    if (input_frame && ensure_resampler(input_frame) < 0) return -1;

    AVFrame* converted = av_frame_alloc();
    if (!converted) return -1;
    av_channel_layout_copy(&converted->ch_layout, &audio_avcc->ch_layout);
    converted->format = audio_avcc->sample_fmt;
    converted->sample_rate = audio_avcc->sample_rate;

    // left at nb_samples 0, so swresample sizes and allocates the destination itself from whatever the
    // decoder handed over plus whatever it is still holding back
    int ret = swr_convert_frame(audio_resampler, converted, input_frame);
    if (ret < 0) {
        printf("Error resampling audio: %s\n", ffmpegErrStr(ret).c_str());
        av_frame_free(&converted);
        return -1;
    }

    if (converted->nb_samples > 0
        && av_audio_fifo_write(audio_fifo, (void**)converted->data, converted->nb_samples) < converted->nb_samples) {
        printf("Could not write to the audio fifo\n");
        av_frame_free(&converted);
        return -1;
    }
    av_frame_free(&converted);
    // AAC accepts one short final frame. Keep the tail when flushing the resampler.
    return encode_fifo(out_stream, input_frame ? aac_frame_size : 1);
  }

  int encode_fifo(AVStream *out_stream, int least) {
    if (song()) {
        // the run-up of a jump, see seek_sound()
        const int64_t early = llround(heard_from * audio_avcc->sample_rate) - next_audio_pts;
        const int samples = clamp<int64_t>(early, 0, av_audio_fifo_size(audio_fifo));
        av_audio_fifo_drain(audio_fifo, samples);
        next_audio_pts += samples;
    }
    while (av_audio_fifo_size(audio_fifo) >= least) {
        const int samples = min(av_audio_fifo_size(audio_fifo), aac_frame_size);
        // the encoder keeps a reference to frames it has been sent, so reusing this one without asking
        // for a private copy would rewrite audio that has not been encoded yet
        if (av_frame_make_writable(audio_output_frame) < 0) return -1;
        if (av_audio_fifo_read(audio_fifo, (void**)audio_output_frame->data, samples) < samples) {
            printf("Short read from the audio fifo\n");
            return -1;
        }

        audio_output_frame->nb_samples = samples;
        audio_output_frame->pts = next_audio_pts;
        // works only because the encoder time_base is {1, sample_rate}, so one sample is one tick; any other time base drifts silently
        next_audio_pts += samples;

        if (send_audio_frame_to_encoder(audio_output_frame, out_stream) < 0) {
            return -1;
        }
    }

    return 0;
  }

  // where the sound handed to the encoder ends, with what the resampler and the fifo still hold
  double encoded_seconds() const {
    return double(next_audio_pts + av_audio_fifo_size(audio_fifo)) / audio_avcc->sample_rate
      + (audio_resampler ? swr_get_delay(audio_resampler, 1000000) / 1e6 : 0);
  }

  int transcode_audio(AVPacket *input_packet, AVStream *out_stream) {
    int response = avcodec_send_packet(audio_decoder_avcc, input_packet);
    if (response < 0) {
        printf("Error while sending packet to decoder: %s\n", av_err2str(response));
        return response;
    }

    while (response >= 0) {
      response = avcodec_receive_frame(audio_decoder_avcc, audio_input_frame);
      if (response == AVERROR(EAGAIN) || response == AVERROR_EOF) {
        break;
      } else if (response < 0) {
        printf("Error while receiving frame from decoder: %s\n", av_err2str(response));
        return response;
      }

      if (response >= 0) {
        int64_t pts = input_packet ? input_packet->pts : AV_NOPTS_VALUE;
        // later than its packet where a decoder leaves out what an encoder put in front of the sound
        if (song() && audio_input_frame->pts != AV_NOPTS_VALUE) pts = audio_input_frame->pts;
        if (!audio_pts_initialized && pts != AV_NOPTS_VALUE) {
          next_audio_pts = av_rescale_q(pts,
                                        input_format_context->streams[audio_index]->time_base,
                                        audio_avcc->time_base);
          audio_pts_initialized = true;
        }
        if (encode_audio(audio_input_frame, out_stream)) return -1;
      }
      av_frame_unref(audio_input_frame);
    }
    return 0;
  }

  int prepare_decoder() {
    if (audio_index < 0) return 0;
    audio_avs = input_format_context->streams[audio_index];

    if (needs_audio_transcoding) {
        if (fill_stream_info(audio_avs, &audio_decoder_avc, &audio_decoder_avcc))
            return -1;

        audio_input_frame = av_frame_alloc();
        if (!audio_input_frame) {
            printf("Could not allocate audio input frame\n");
            return -1;
        }

        audio_output_frame = av_frame_alloc();
        if (!audio_output_frame) {
            printf("Could not allocate audio output frame\n");
            return -1;
        }
    }
    return 0;
  }

  // Returns the requested audioStreamIndex when valid, else the audio stream to start with.
  int collect_audio_streams(bool skip_metadata) {
    audio_streams.clear();
    audio_index = -1;
    int first_audio = -1;
    int first_usable = -1;
    int first_default = -1;
    bool selected_valid = false;
    for (int i = 0; i < input_format_context->nb_streams; i++) {
      AVStream* in_stream = input_format_context->streams[i];
      if (in_stream->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
      if (first_audio < 0) first_audio = i;
      const bool usable = output_accepts_audio(in_stream->codecpar);
      if (first_usable < 0 && usable) first_usable = i;
      if (first_default < 0 && usable && (in_stream->disposition & AV_DISPOSITION_DEFAULT)) first_default = i;
      if (i == selected_audio_index) selected_valid = true;
      if (skip_metadata) continue;
      AudioStream audio_stream;
      audio_stream.streamIndex = i;
      if (auto lang = av_dict_get(in_stream->metadata, "language", NULL, 0)) audio_stream.language = lang->value;
      if (auto title = av_dict_get(in_stream->metadata, "title", NULL, 0)) audio_stream.title = title->value;
      audio_stream.disposition = in_stream->disposition;
      audio_streams.push_back(std::move(audio_stream));
    }
    // Default to the first track that the file marks as its default, else to its first, of those that can actually
    // reach the output. A file whose first track is a codec this build has no decoder for would otherwise play silent,
    // while a perfectly usable second track sat next to it. An explicit choice is still honoured as made.
    if (selected_valid) return selected_audio_index;
    if (const int filled = filled_track(AVMEDIA_TYPE_AUDIO); filled >= 0) return filled;
    return first_default >= 0 ? first_default : first_usable >= 0 ? first_usable : first_audio;
  }

  bool is_realmedia() const { return !strcmp(input_format_context->iformat->name, "rm"); }

  /** A transport or program stream. It has no index, and no place in it is known but its start. */
  bool is_recording() const {
    const string_view format = input_format_context->iformat->name;
    return format == "mpegts" || format == "mpeg";
  }

  /** RealMedia can name a track for each speed of a connection and hold packets for one of them only. -1 where this does not matter. */
  int filled_track(AVMediaType type) const {
    return is_realmedia() ? av_find_best_stream(input_format_context, type, -1, -1, nullptr, 0) : -1;
  }

  void init_input() {
    uint8_t* input_avio_buffer = (uint8_t*)av_malloc(buffer_size);
    // args after the buffer size: 0 = not writing, this = opaque, avio_read = custom read, nullptr = no write, avio_seek = custom seek
    input_avio_context = avio_alloc_context(
      input_avio_buffer,
      buffer_size,
      0,
      this,
      avio_read,
      nullptr,
      avio_seek
    );
    input_format_context = avformat_alloc_context();
    input_format_context->pb = input_avio_context;

    int ret = avformat_open_input(&input_format_context, NULL, nullptr, nullptr);
    if (ret < 0) {
      throw std::runtime_error(
        "Could not open input: " + ffmpegErrStr(ret)
      );
    }
    // it spreads the sound of some seconds over as many seconds of pictures, and all of it is needed for the first of it
    sound_ahead = is_realmedia();
    if (input_format_context->duration == AV_NOPTS_VALUE && input_format_context->nb_streams && !strncmp(input_format_context->iformat->name, "matroska", 8)) find_length();
  }

  /**
   * A browser that hands out a recording piece by piece names no length at its front, and a recorder that crashed left none there. The last
   * block tells it. It lies in a cluster, which names a time that its blocks count from.
   */
  void find_length() {
    auto* film = input_format_context;
    const int64_t back = avio_tell(film->pb);
    std::vector<uint8_t> end(clamp<int64_t>(input_length - back, 0, 2 << 20));
    ::avio_seek(film->pb, input_length - end.size(), SEEK_SET);
    const int read = ::avio_read(film->pb, end.data(), end.size());
    // of an end that is not all there the last block would be a wrong one
    end.resize(film->pb->error ? 0 : max(0, read));
    forget_failed_read();
    ::avio_seek(film->pb, back, SEEK_SET);

    size_t at = 0;
    const auto byte = [&] { return at < end.size() ? end[at++] : 0; };
    // the zeros at the front of a number tell how many bytes follow the first
    const auto number = [&](bool whole) {
      const int first = byte(), more = __builtin_clz(first | 1) - 24;
      uint64_t value = whole ? first : first & (0x7f >> more);
      for (int i = 0; i < more; ++i) value = value << 8 | byte();
      return value;
    };
    static constexpr uint8_t CLUSTER[] = { 0x1f, 0x43, 0xb6, 0x75 };
    at = search(end.begin(), end.end(), std::begin(CLUSTER), std::end(CLUSTER)) - end.begin();
    int64_t cluster = 0, last = 0;
    while (at < end.size()) {
      const auto id = number(true), size = number(false);
      // the group of a block, which holds that and more
      if (id == 0x1f43b675 || id == 0xa0) continue;
      const size_t from = at;
      if (id == 0xe7) {
        cluster = 0;
        for (uint64_t i = 0; i < min<uint64_t>(size, 8); ++i) cluster = cluster << 8 | byte();
      }
      if (id == 0xa3 || id == 0xa1) {
        number(false);
        const int high = byte();
        last = max(last, cluster + int16_t(high << 8 | byte()));
      }
      if (size > end.size() - from) break;
      at = from + size;
    }
    // below 0 for a time that is too large to count, as damaged films have it
    last_block = max<int64_t>(0, av_rescale_q(last, film->streams[0]->time_base, AV_TIME_BASE_Q));
  }

  void destroy_input() {
    if (input_avio_context) {
      av_free(input_avio_context->buffer);
      input_avio_context->buffer = nullptr;
      avio_context_free(&input_avio_context);
      input_avio_context = nullptr;
    }
    if (input_format_context) {
      avformat_close_input(&input_format_context);
      input_format_context = nullptr;
    }
  }

  void init_output() {
    // a fresh output context has not been finalized, whatever the previous one had done
    output_finalized = false;
    header_pending = false;
    last_video_dts = AV_NOPTS_VALUE;
    last_audio_dts = AV_NOPTS_VALUE;
    total_clamped_audio_dts = 0;
    total_clamped_video_dts = 0;
    // Keep the non-seekable output buffer large enough for movenc update_size() calls on moov/moof
    // even when a caller sets a small demuxer read-ahead bufferSize.
    static constexpr int MIN_OUTPUT_BUFFER_SIZE = 256 * 1024;
    const int output_buffer_size = std::max(buffer_size, MIN_OUTPUT_BUFFER_SIZE);
    uint8_t* output_avio_buffer = (uint8_t*)av_malloc(output_buffer_size);
    // args after the buffer size: 1 = write flag, this = opaque, nullptr = no read/write_packet/seek (write_data_type below)
    output_avio_context = avio_alloc_context(
      output_avio_buffer,
      output_buffer_size,
      1,
      this,
      nullptr,
      nullptr,
      nullptr
    );
    output_avio_context->write_data_type = avio_write_data_type;

    avformat_alloc_output_context2(&output_format_context, NULL, "mp4", NULL);
    output_format_context->pb = output_avio_context;
  }

  void clear_video_queues() {
    for (auto& item : unset_video_dts) {
      av_packet_free(&item.packet);
    }
    unset_video_dts.clear();
    for (auto& item : ready_video) {
      av_packet_free(&item.packet);
    }
    ready_video.clear();
    drop_cut_video();
    seen_from = -INFINITY;
    first_keyframe = AV_NOPTS_VALUE;
  }

  void destroy_output() {
    pending_video.reset();
    clear_video_queues();
    pending_audio.reset();
    header_pending = false;
    if (output_avio_context) {
      av_free(output_avio_context->buffer);
      output_avio_context->buffer = nullptr;
      avio_context_free(&output_avio_context);
      output_avio_context = nullptr;
    }
    if (output_format_context) {
      avformat_free_context(output_format_context);
      output_format_context = nullptr;
    }
  }

  // input-only discovery, shared by both init_streams branches and by the thumbnail path, which has no output
  void find_video_stream() {
    // what the container says of the colours, for FFmpeg's HEVC decoder forgets it where the stream says nothing
    std::vector<Colours> said;
    std::vector<AVDictionary*> probe(input_format_context->nb_streams);
    for (unsigned i = 0; i < probe.size(); i++) {
      const auto* par = input_format_context->streams[i]->codecpar;
      said.push_back(Colours::of(par));
      // FFmpeg 9 can parse picture headers and infer reordering without reconstructing
      // pixels. Only the probe gets these options. Playback and previews open their own decoder.
      if (par->codec_id == AV_CODEC_ID_H264 || par->codec_id == AV_CODEC_ID_HEVC) {
        av_dict_set(&probe[i], "skip_pred", "all", 0);
        av_dict_set(&probe[i], "skip_idct", "all", 0);
      }
    }
    int ret = avformat_find_stream_info(input_format_context, probe.data());
    for (auto& options : probe) av_dict_free(&options);
    if (ret < 0) {
      throw std::runtime_error(
        "Could not find stream info: " + ffmpegErrStr(ret)
      );
    }

    number_of_streams = input_format_context->nb_streams;
    video_stream_index = -1;
    video_mime_type.clear();

    // The first stream that can actually be muxed wins, and a file with none still keeps a video stream
    // for the thumbnail path to decode. Taking whichever came last meant one trailing mjpeg preview track
    // decided the whole file was unplayable, and a cover image is a video stream to lavf as well: picking
    // one makes every seek and every thumbnail read from a single still.
    int fallback = -1;
    const int filled = filled_track(AVMEDIA_TYPE_VIDEO);
    for (int i = 0; i < number_of_streams; i++) {
      AVStream* in_stream = input_format_context->streams[i];
      AVCodecParameters* in_codecpar = in_stream->codecpar;
      if (in_codecpar->codec_type != AVMEDIA_TYPE_VIDEO) continue;
      if (filled >= 0 && i != filled) continue;
      if (in_stream->disposition & AV_DISPOSITION_ATTACHED_PIC) continue;
      if (fallback < 0) fallback = i;
      if (software) {
        if (!avcodec_find_decoder(in_codecpar->codec_id)) continue;
        video_stream_index = i;
        video_mime_type = parse_video_mime_type(in_stream);
        break;
      }

      std::string mime = parse_video_mime_type(in_stream);
      if (mime.empty()) continue;
      video_stream_index = i;
      video_mime_type = mime;
      break;
    }
    if (video_stream_index < 0) video_stream_index = fallback;

    if (video_stream_index >= 0) {
      AVStream* chosen = input_format_context->streams[video_stream_index];
      container_colours = video_stream_index < said.size() ? said[video_stream_index] : Colours();
      Colours::of(chosen->codecpar).or_else(container_colours).put(chosen->codecpar);
      count_from_start_of(chosen);
    }
  }

  void count_from_start_of(const AVStream* stream) {
    start_time_offset = stream->start_time != AV_NOPTS_VALUE && (stream->start_time > 0 || stream->pts_wrap_bits == 33)
      ? av_rescale_q(stream->start_time, stream->time_base, AV_TIME_BASE_Q)
      : 0;
  }

  /** Of the film in seconds, 0 when the file does not say. */
  double duration_in_seconds() const {
    const int64_t length = last_block ? max<int64_t>(0, last_block - start_time_offset) : input_format_context->duration;
    return length == AV_NOPTS_VALUE ? 0 : double(length) / AV_TIME_BASE;
  }

  /** Whether the file has no picture. Then its times and jumps go by the sound. */
  bool song() const { return video_stream_index < 0; }

  void go_by_sound() {
    const auto* stream = input_format_context->streams[audio_index];
    count_from_start_of(stream);
    // FFmpeg finds a place in WAV by the byte rate of its header, and writes a wrong one itself for G.722
    auto* par = stream->codecpar;
    if (const int64_t bits = av_get_exact_bits_per_sample(par->codec_id)) par->bit_rate = bits * par->sample_rate * par->ch_layout.nb_channels;
  }

  int64_t offset_in(AVRational time_base) {
    return start_time_offset ? av_rescale_q(start_time_offset, AV_TIME_BASE_Q, time_base) : 0;
  }

  int seek_to_start() {
    if (song()) return seek_sound(0);
    // A recording can start at any time, below 0 as well, and its first two pictures can have the same one. FLV refuses a time before its
    // first picture, and a raw stream has none.
    const int ret = is_recording() ? -1 : av_seek_frame(input_format_context, video_stream_index, 0, AVSEEK_FLAG_BACKWARD);
    return ret < 0 ? go_to(0) : ret;
  }

  // Goes further back than asked, since a decoder needs a run-up: more than 0.1 s for lossless WMA and an MP3 of 8 kbit/s. What
  // is converted loses it again in encode_fifo().
  int seek_sound(double timestamp) {
    auto* stream = input_format_context->streams[audio_index];
    // FLAC refuses the last places before its end, and old RealAudio all of them
    for (double back = needs_audio_transcoding ? 1 : 0.1; back < timestamp; back *= 2) {
      const double from = timestamp - back;
      const int64_t target = offset_in(stream->time_base) + av_rescale_q(from * AV_TIME_BASE, AV_TIME_BASE_Q, stream->time_base);
      if (av_seek_frame(input_format_context, audio_index, target, AVSEEK_FLAG_BACKWARD) < 0) continue;
      // for a codec in WAV whose packets have no time
      if (needs_audio_transcoding) next_audio_pts = llround(from * audio_avcc->sample_rate);
      return 0;
    }
    next_audio_pts = 0;
    // Matroska can index both the first Opus packet (-7 ms) and the cue for it (0).
    // FFmpeg 9 reports the start after codec delay. Seeking there skips the first packet.
    int64_t start = stream->start_time == AV_NOPTS_VALUE ? 0 : min<int64_t>(stream->start_time, 0);
    if (const auto* first = avformat_index_get_entry(stream, 0); first && first->timestamp != AV_NOPTS_VALUE)
      start = min(start, first->timestamp);
    if (av_seek_frame(input_format_context, audio_index, start, AVSEEK_FLAG_BACKWARD) >= 0
        || av_seek_frame(input_format_context, -1, 0, AVSEEK_FLAG_BYTE) >= 0) return 0;
    // Shorten refuses that as well
    avformat_flush(input_format_context);
    return min<int64_t>(::avio_seek(input_format_context->pb, 0, SEEK_SET), 0);
  }

  // a timestamp read straight off a packet or an index entry, as seconds from the start of the content
  double content_seconds(int64_t timestamp, AVRational time_base) {
    return (timestamp - offset_in(time_base)) * av_q2d(time_base);
  }

  /**
   * How much later than its index says an mp4 shows a picture, in the time base of the track. That index has the times pictures are decoded
   * at, and FFmpeg seeks by the times they are shown at. It has moved the index so that the first picture to be seen is there at the start.
   */
  int64_t index_delay(AVStream* stream) {
    if (strncmp(input_format_context->iformat->name, "mov,", 4) != 0 || stream->start_time == AV_NOPTS_VALUE) return 0;
    const int count = avformat_index_get_entries_count(stream);
    for (int i = 0; i < count; i++) {
      const AVIndexEntry* entry = avformat_index_get_entry(stream, i);
      if (!(entry->flags & AVINDEX_DISCARD_FRAME)) return max<int64_t>(0, stream->start_time - entry->timestamp);
    }
    return 0;
  }

  /** Whether it is an mp4 in fragments. Its index has the pictures of those that were read: the first, the last for its length, and where a jump led. */
  bool in_fragments() const {
    int64_t count = 0;
    return av_opt_get_int(input_format_context, "nb_fragments", AV_OPT_SEARCH_CHILDREN, &count) >= 0 && count > 0;
  }

  /**
   * Without the ones that a trimmed film hides, and in fragments up to the first gap: a picture 10 s behind the one before it has others in between.
   * None of a recording: there FFmpeg lists each picture it has read, at the start and the end, and calls all of them keyframes.
   */
  std::vector<Index> list_keyframes(AVStream* stream) {
    std::vector<Index> keyframes;
    if (is_recording()) return keyframes;
    const int64_t delay = index_delay(stream);
    const int64_t gap = in_fragments() ? av_rescale_q(10, { 1, 1 }, stream->time_base) : INT64_MAX;
    const int count = avformat_index_get_entries_count(stream);
    const auto visible = [](const AVIndexEntry* entry) {
      return (entry->flags & (AVINDEX_KEYFRAME | AVINDEX_DISCARD_FRAME)) == AVINDEX_KEYFRAME;
    };
    // An MP4 index includes every picture. Count only the keys before a large allocation.
    int keys = count;
    if (count > 1024) {
      keys = 0;
      for (int i = 0; i < count; i++) keys += visible(avformat_index_get_entry(stream, i));
    }
    keyframes.reserve(keys);
    const auto offset = offset_in(stream->time_base);
    const double seconds = av_q2d(stream->time_base);
    for (int i = 0; i < count; i++) {
      const auto* entry = avformat_index_get_entry(stream, i);
      if (gap != INT64_MAX && i && entry->timestamp - avformat_index_get_entry(stream, i - 1)->timestamp > gap) break;
      if (visible(entry)) keyframes.push_back({ double(i), (entry->timestamp + delay - offset) * seconds, double(entry->pos) });
    }
    return keyframes;
  }

  template<typename Result>
  void load_index(Result& result) {
    // Seeking populates Matroska's cues and returns the input to the first packet.
    AVStream* stream = song() ? nullptr : input_format_context->streams[video_stream_index];
    if (stream) seek_to_start();
    auto keys = stream ? list_keyframes(stream) : std::vector<Index>{};
#ifdef __EMSCRIPTEN__
    result.indexes = vector_bytes(keys);
#else
    result.indexes = std::move(keys);
#endif
    const auto* par = stream ? stream->codecpar : nullptr;
    result.video_extradata = par && par->extradata && par->extradata_size > 0
      ? output_bytes(par->extradata, par->extradata_size) : output_bytes(nullptr, 0);
  }

  std::string parse_video_mime_type(AVStream* in_stream) {
    AVCodecParameters* in_codecpar = in_stream->codecpar;
    // an AVI, an OGM or a raw film says no more than when a picture is decoded, and with B-frames a browser would show them in that order
    const string_view format = input_format_context->iformat->name;
    if (in_codecpar->video_delay && (format == "avi" || format == "ogg" || format == "h264" || format == "hevc")) return "";
    switch (in_codecpar->codec_id) {
      case AV_CODEC_ID_H264: return parse_h264_mime_type(in_codecpar);
      case AV_CODEC_ID_HEVC: return parse_h265_mime_type(in_codecpar);
      case AV_CODEC_ID_VP9:  return parse_vp9_mime_type(in_codecpar, in_stream->avg_frame_rate);
      case AV_CODEC_ID_AV1:  return parse_av1_mime_type(in_codecpar);
      default:               return "";
    }
  }

  /**
   * Build the input-to-output stream map, and decide what each stream becomes.
   *
   * `skip` is the seek path, which rebuilds the muxer from scratch and so must produce the exact same map,
   * but has no use for subtitles or chapters: those were handed over once at init and do not
   * change. Neither do the streams, and probing them again reads the file at the old position, up to 5 MB of it
   * for as long as any track lacks a parameter, and in mpegts the end of the file too.
   */
  void init_streams(bool skip = false) {
    if (!skip) find_video_stream();
    av_freep(&streams_list);

    streams_list = (int*)av_calloc(number_of_streams, sizeof(*streams_list));
    if (!streams_list) {
      throw std::runtime_error("Could not allocate streams_list");
    }

    const int effective_audio = collect_audio_streams(skip);

    int out_index = 0;
    for (int i = 0; i < number_of_streams; i++) {
      AVStream* in_stream = input_format_context->streams[i];
      AVCodecParameters* in_codecpar = in_stream->codecpar;
      streams_list[i] = -1;

      if (in_codecpar->codec_type == AVMEDIA_TYPE_SUBTITLE) {
        if (skip) continue;
        SubtitleFragment subtitle_fragment = SubtitleFragment();
        subtitle_fragment.streamIndex = i;
        subtitle_fragment.isHeader = true;
        subtitle_fragment.codec = subtitle_codec_name(in_codecpar->codec_id);
        subtitle_fragment.start = 0;
        subtitle_fragment.end = 0;
        AVDictionaryEntry* lang = av_dict_get(in_stream->metadata, "language", NULL, 0);
        if (lang) subtitle_fragment.language = lang->value;
        AVDictionaryEntry* title = av_dict_get(in_stream->metadata, "title", NULL, 0);
        if (title) subtitle_fragment.title = title->value;
        subtitle_fragment.disposition = in_stream->disposition;
        if (AVCodecContext* text = text_subtitle_decoder(i)) {
          if (text->subtitle_header && text->subtitle_header_size > 0)
            subtitle_fragment.data.assign((char*)text->subtitle_header, text->subtitle_header_size);
        } else if (is_text_subtitle(in_codecpar->codec_id)) {
          if (in_codecpar->extradata && in_codecpar->extradata_size > 0)
            subtitle_fragment.data.assign((char*)in_codecpar->extradata, in_codecpar->extradata_size);
        } else {
          assign_subtitle_bytes(subtitle_fragment, in_codecpar->extradata, in_codecpar->extradata_size);
        }

        subtitles.push_back(std::move(subtitle_fragment));
        continue;
      }

      if (in_codecpar->codec_type == AVMEDIA_TYPE_VIDEO) {
        // one video track reaches the output: the one find_video_stream picked, and only if mp4 can carry
        // it and a browser can name it. A cover image or a second angle muxed alongside would each get
        // their own track, and MediaSource takes the first one it finds.
        if (sound_alone || i != video_stream_index || video_mime_type.empty()) continue;
      }

      if (in_codecpar->codec_type == AVMEDIA_TYPE_AUDIO) {
        if (i != effective_audio || !output_accepts_audio(in_codecpar)) continue;
        audio_index = i;
        if (needs_transcoding_to_aac(in_codecpar)) {
          needs_audio_transcoding = true;
          audio_mime_type = "mp4a.40.2"; // describes the AAC-LC output, not the compressed input
        } else {
          audio_mime_type = parse_audio_mime_type(in_codecpar);
        }
      }

      if (in_codecpar->codec_type != AVMEDIA_TYPE_VIDEO && in_codecpar->codec_type != AVMEDIA_TYPE_AUDIO) {
        continue;
      }

      AVStream* out_stream = avformat_new_stream(output_format_context, nullptr);
      if (!out_stream) {
        throw std::runtime_error("Could not allocate an output stream");
      }

      // transcoded audio is copied as-is on purpose: prepare_audio_encoder runs later in init() and
      // overwrites these with the aac encoder's own parameters
      int cpRet = avcodec_parameters_copy(out_stream->codecpar, in_codecpar);
      if (cpRet < 0) {
        throw std::runtime_error(
          "Could not copy codec parameters: " + ffmpegErrStr(cpRet)
        );
      }

      // The input container's fourcc means nothing to mp4, and movenc rejects the ones it does not
      // recognise rather than substituting its own: AVI's 'H264' tag made every avi file fail with
      // "Could not find tag for codec h264 in stream #0". Zero asks movenc to pick the mp4 tag itself.
      out_stream->codecpar->codec_tag = 0;

      // Chrome refuses Opus whose header names another rate than 48 kHz for what it was made of, such as a CD
      if (in_codecpar->codec_id == AV_CODEC_ID_OPUS && in_codecpar->extradata_size >= 16)
        AV_WL32(out_stream->codecpar->extradata + 12, 48000);

      if (i == video_stream_index) {
        // movenc takes the track header's from the stream and the sample entry's from its parameters
        out_stream->sample_aspect_ratio = out_stream->codecpar->sample_aspect_ratio = pixel_shape();
        // A small film that says nothing is BT.601 to every player, and to Chrome too, but not through MediaSource. It
        // has to be told, and movenc writes no colours unless it knows all three.
        if (in_codecpar->color_space == AVCOL_SPC_UNSPECIFIED && in_codecpar->width < 1280 && in_codecpar->height <= 576)
          Colours::of(in_codecpar).or_else({ AVCOL_PRI_BT709, AVCOL_TRC_BT709, AVCOL_SPC_SMPTE170M }).put(out_stream->codecpar);
      }

      streams_list[i] = out_index++;
    }

    if (software) {
      if (video_stream_index < 0) throw runtime_error("No decodable video track");
      if (!open_video_decoder())
        throw runtime_error("No decodable video track: " + string(avcodec_get_name(input_format_context->streams[video_stream_index]->codecpar->codec_id)));
      if (!video_frame && !(video_frame = av_frame_alloc())) throw bad_alloc();
    } else if (sound_alone) {
      if (audio_index < 0) throw runtime_error("No playable audio track");
      if (song() && !skip) go_by_sound();
    } else if (video_stream_index < 0 || video_mime_type.empty()) {
      throw std::runtime_error(
        "No playable video track: the file has no video stream, or its codec cannot be carried by mp4"
      );
    }
  }

  void destroy_audio_bsf() {
    if (audio_bsf) av_bsf_free(&audio_bsf);
    audio_bsf = nullptr;
  }

  /**
   * mp4 stores AAC as raw frames plus a single AudioSpecificConfig in the sample entry. mpegts and .aac
   * hand over ADTS instead, which repeats that configuration in a header on every frame and leaves the
   * stream's extradata empty, so movenc refuses the packets outright: "Malformed AAC bitstream detected".
   *
   * aac_adtstoasc converts them, but the sample entry has to be right before the first packet is written,
   * and empty_moov writes the header before any packet exists. So the filter is primed here on a single
   * packet purely to learn the configuration, and the input is rewound before anything is muxed. lavf will
   * not insert this itself: its automatic filtering runs per packet, which is already too late.
   */
  void prepare_audio_bitstream_filter(bool skip) {
    destroy_audio_bsf();
    if (audio_index < 0 || needs_audio_transcoding || streams_list[audio_index] < 0) return;

    AVStream* in_stream = input_format_context->streams[audio_index];
    AVCodecParameters* in_codecpar = in_stream->codecpar;
    if (in_codecpar->codec_id != AV_CODEC_ID_AAC || in_codecpar->extradata_size > 0) return;

    const AVBitStreamFilter* filter = av_bsf_get_by_name("aac_adtstoasc");
    if (!filter || av_bsf_alloc(filter, &audio_bsf) < 0) {
      destroy_audio_bsf();
      return;
    }

    audio_bsf->time_base_in = in_stream->time_base;
    if (avcodec_parameters_copy(audio_bsf->par_in, in_codecpar) < 0 || av_bsf_init(audio_bsf) < 0) {
      destroy_audio_bsf();
      return;
    }
    // the configuration is for the header, and a seek discards its header
    if (skip) return;

    // One audio packet is all the filter needs to work the configuration out. It publishes it as
    // NEW_EXTRADATA side data on the packet it hands back rather than on its own par_out, so that is what
    // this reads; par_out is kept as a fallback because older builds of the filter set it there instead.
    std::vector<uint8_t> config;
    AVPacket* probe = av_packet_alloc();
    AVPacket* filtered = av_packet_alloc();
    for (int reads = 0; probe && filtered && reads < 512 && config.empty(); reads++) {
      if (av_read_frame(input_format_context, probe) < 0) break;
      if (probe->stream_index != audio_index) {
        av_packet_unref(probe);
        continue;
      }
      // send takes the contents and leaves probe blank, which is exactly the state the next read wants
      if (av_bsf_send_packet(audio_bsf, probe) == 0) {
        while (av_bsf_receive_packet(audio_bsf, filtered) == 0) {
          size_t size = 0;
          const uint8_t* side = av_packet_get_side_data(filtered, AV_PKT_DATA_NEW_EXTRADATA, &size);
          if (side && size > 0 && config.empty()) config.assign(side, side + size);
          av_packet_unref(filtered);
        }
      }
      av_packet_unref(probe);
    }
    av_packet_free(&probe);
    av_packet_free(&filtered);

    if (config.empty() && audio_bsf->par_out->extradata_size > 0) {
      config.assign(
        audio_bsf->par_out->extradata,
        audio_bsf->par_out->extradata + audio_bsf->par_out->extradata_size
      );
    }

    if (!config.empty()) {
      AVCodecParameters* out_codecpar = output_format_context->streams[streams_list[audio_index]]->codecpar;
      uint8_t* copy = (uint8_t*)av_mallocz(config.size() + AV_INPUT_BUFFER_PADDING_SIZE);
      if (copy) {
        std::memcpy(copy, config.data(), config.size());
        av_freep(&out_codecpar->extradata);
        out_codecpar->extradata = copy;
        out_codecpar->extradata_size = (int)config.size();
      }
    }

    // The filter keeps nothing across packets except the fact that it has already reported the
    // configuration once, so it carries straight on from a clean queue; only the packets it consumed
    // above have to be read a second time.
    av_bsf_flush(audio_bsf);
    seek_to_start();
  }

  // aac_adtstoasc emits exactly one packet for every packet it is given, so this stays a substitution
  bool filter_audio_packet(AVPacket* pkt) {
    if (!audio_bsf) return true;
    if (av_bsf_send_packet(audio_bsf, pkt) < 0) return false;
    return av_bsf_receive_packet(audio_bsf, pkt) == 0;
  }

  // A text track (SubRip, WebVTT, mov_text, plain text) has no ASS header and carries plain or HTML-tagged
  // lines, which the player cannot read. FFmpeg's own decoder turns it into an ASS header and ASS event
  // lines, the same shape a Matroska ASS track has. Kept across seeks: it holds nothing of the input's.
  std::map<int, AVCodecContext*> text_subtitle_decoders;

  // nullptr for any other subtitle codec, which passes through as it is
  AVCodecContext* text_subtitle_decoder(int stream_index) {
    if (auto found = text_subtitle_decoders.find(stream_index); found != text_subtitle_decoders.end()) return found->second;
    AVStream* stream = input_format_context->streams[stream_index];
    AVCodecContext* avcc = nullptr;
    switch (stream->codecpar->codec_id) {
      case AV_CODEC_ID_SUBRIP:
      case AV_CODEC_ID_TEXT:
      case AV_CODEC_ID_WEBVTT:
      case AV_CODEC_ID_MOV_TEXT: {
        const AVCodec* codec = avcodec_find_decoder(stream->codecpar->codec_id);
        if (!codec || !(avcc = avcodec_alloc_context3(codec))) break;
        avcodec_parameters_to_context(avcc, stream->codecpar);
        avcc->pkt_timebase = stream->time_base;
        if (avcodec_open2(avcc, codec, nullptr) < 0) avcodec_free_context(&avcc);
        break;
      }
      default:
        break;
    }
    text_subtitle_decoders[stream_index] = avcc;
    return avcc;
  }

  // from the clock of the input to one that is at 0 where the content starts
  void to_content_time(AVPacket* packet) {
    const int64_t offset = offset_in(input_format_context->streams[packet->stream_index]->time_base);
    if (packet->pts != AV_NOPTS_VALUE) packet->pts -= offset;
    if (packet->dts != AV_NOPTS_VALUE) packet->dts -= offset;
  }

  // the lines of a packet of a subtitle track, for the caller
  void collect_lines(AVPacket* packet) {
    const AVStream* stream = input_format_context->streams[packet->stream_index];
    const AVRational time_base = stream->time_base;
    const AVCodecID codec_id = stream->codecpar->codec_id;
    const int64_t ts = packet->pts != AV_NOPTS_VALUE ? packet->pts : (packet->dts != AV_NOPTS_VALUE ? packet->dts : 0);
    SubtitleFragment line;
    line.streamIndex = packet->stream_index;
    line.isHeader = false;
    line.codec = subtitle_codec_name(codec_id);
    line.start = av_rescale_q(ts, time_base, { 1, 1000 });
    line.end   = line.start + (packet->duration > 0 ? av_rescale_q(packet->duration, time_base, { 1, 1000 }) : 0);
    AVCodecContext* text = text_subtitle_decoder(packet->stream_index);
    if (!text) {
      if (is_text_subtitle(codec_id)) {
        if (packet->data && packet->size > 0)
          line.data.assign((char*)packet->data, packet->size);
      } else {
        assign_subtitle_bytes(line, packet->data, packet->size);
      }
      subtitles.push_back(std::move(line));
      return;
    }
    AVSubtitle decoded;
    int got = 0;
    if (avcodec_decode_subtitle2(text, &decoded, &got, packet) < 0 || !got) return;
    for (unsigned r = 0; r < decoded.num_rects; r++) {
      if (!decoded.rects[r]->ass) continue;
      SubtitleFragment cue = line;
      cue.data = decoded.rects[r]->ass;
      subtitles.push_back(std::move(cue));
    }
    avsubtitle_free(&decoded);
  }

  void destroy_text_subtitle_decoders() {
    for (auto& [index, avcc] : text_subtitle_decoders) avcodec_free_context(&avcc);
    text_subtitle_decoders.clear();
  }

  void destroy_streams() {
    if (streams_list) {
      av_freep(&streams_list);
      streams_list = nullptr;
    }
  }

  void prepare_audio_transcoder() {
    if (prepare_decoder() < 0 || prepare_audio_encoder() < 0)
      throw runtime_error("Could not prepare audio transcoder");
  }

  void prepare_output(bool skip = false) {
    if (software && audio_index < 0) return;
    prepare_audio_transcoder();
    prepare_audio_bitstream_filter(skip);
    if (audio_index >= 0) {
      auto* stream = output_format_context->streams[streams_list[audio_index]];
      if (needs_audio_transcoding) {
        avcodec_parameters_from_context(stream->codecpar, audio_avcc);
        // required by the mp4 muxer, avcodec_parameters_from_context does not set it
        stream->codecpar->frame_size = aac_frame_size;
        stream->time_base = audio_avcc->time_base;
      }
      if (!skip && stream->codecpar->codec_id == AV_CODEC_ID_AAC)
        header_aac = AacConfig(stream->codecpar->extradata, stream->codecpar->extradata_size);
      if (!skip) header_rate = stream->codecpar->sample_rate;
      stream->codecpar->sample_rate = header_rate;
    }
    write_header(skip);
  }

  void write_header(bool reuse_init) {
    AVDictionary* opts = nullptr;
    av_dict_set(&opts, "strict", "experimental", 0);
    av_dict_set(&opts, "c", "copy", 0);
    // frag_custom rather than frag_keyframe: this class closes fragments itself, on FRAGMENT_SECONDS,
    // so a long GOP no longer decides how much muxing a caller waits through. See FRAGMENT_SECONDS.
    /*
     * `delay_moov` is added ONLY for the codecs that cannot go without it.
     *
     * ac3 and eac3 fill their mp4 sample entry from the first packet, so empty_moov on its own fails
     * outright with "Cannot write moov atom before EAC3 packets parsed". delay_moov holds the moov back
     * until that packet has been muxed. Everything else keeps the old flags, and the old bytes, which is
     * why this is conditional rather than always on.
     */
    // A seek reuses the caller's init segment. The new position may be past the end of
    // the audio, where no packet can ever supply another AC-3 configuration.
    header_pending = !reuse_init && needs_delayed_moov();
    if (reuse_init) av_dict_set(&opts, "reuse_init", "1", 0);
    av_dict_set(
      &opts,
      "movflags",
      header_pending
        ? "frag_custom+empty_moov+default_base_moof+delay_moov+frag_discont"
        : "frag_custom+empty_moov+default_base_moof+frag_discont",
      0
    );
    /*
     * Each track at its own content time plus OUTPUT_TS_OFFSET_SECONDS, at load and after every seek. FFmpeg's
     * default for fragments without an edit list shifts every track by the lowest first decode time, which on a
     * B-frame stream wrote the picture and the sound 2 frames after the subtitles and the index (82 ms at 23.976 fps,
     * in Chrome 155 and Firefox 157). Each of the four is needed, as the timeline tests show: without frag_discont a
     * track's decode times start from its own first packet, without avoid_negative_ts the shift comes back, without
     * the offset the first decode time is negative, and without use_editlist movenc keeps edit lists once nothing may
     * be shifted, which moves a B-frame stream's pictures and starts each delay_moov seek run with an empty edit,
     * one Chrome ignores and Firefox plays at twice its time.
     */
    av_dict_set(&opts, "use_editlist", "0", 0);
    av_dict_set(&opts, "avoid_negative_ts", "disabled", 0);
    av_dict_set(&opts, "output_ts_offset", std::to_string(OUTPUT_TS_OFFSET_SECONDS).c_str(), 0);

    if (!reuse_init) header_bytes = 0;
    int ret = avformat_write_header(output_format_context, &opts);
    av_dict_free(&opts);
    // The final header flush happens after FFmpeg checks the callback's status.
    check_output(output_avio_context->error);
    if (ret < 0) {
      throw std::runtime_error(
        "Could not write header: " + ffmpegErrStr(ret)
      );
    }
    // tfra indexes moof boxes by absolute file position. This new, empty AVIO
    // buffer follows the original ftyp and moov, even on a seek to zero.
    if (reuse_init) output_avio_context->pos = header_bytes;
  }

  void reset_fragment() {
    duration = 0;
    pts = 0;
    pos = 0;
    frag_open = false;
    frag_pts = 0;
    frag_pos = 0;
    frag_seconds = 0;
    frag_max_pts = AV_NOPTS_VALUE;
    pending_video.reset();
    clear_video_queues();
    pending_audio.reset();
    waiting_audio.clear();
    place = {};
    audio_end = INFINITY;
    lateness = {};
    unseen_until = 0;
    newest_picture = -INFINITY;
    after_copied_audio = false;
    frag_closed = false;
    closed_pts = 0;
    closed_pos = 0;
    closed_seconds = 0;
    cut_on_length_until = -1;
  }

  // Leaves the keyframe at or before `timestamp` in `packet`, with pos/pts/duration updated to match.
  // False means there is nothing to hand back: a failed seek, a cancelled read, or EOF.
  bool seek_to_keyframe(double timestamp) {
    forget_failed_read();
    AVStream* video_stream = input_format_context->streams[video_stream_index];

    // the caller counts from the start of the content, the input counts from its own clock, and
    // offset_in is the difference. Without it a file whose clock starts at 600s answers every seek with
    // the beginning of the file, since every target asked for is far behind where the content begins.
    int64_t seek_target = offset_in(video_stream->time_base) + llrint(timestamp / av_q2d(video_stream->time_base));
    // In an mp4 the last picture before the next keyframe. FFmpeg takes the delay off the target, twice where pictures are stored with
    // negative offsets, and for one within the open group behind a keyframe it goes to the keyframe before. In fragments our patch does it.
    if (const int64_t delay = in_fragments() ? 0 : index_delay(video_stream)) {
      const int next = av_index_search_timestamp(video_stream, seek_target - delay + 1, 0);
      const int last = (next < 0 ? avformat_index_get_entries_count(video_stream) : next) - 1;
      if (last >= 0) seek_target = max(seek_target, avformat_index_get_entry(video_stream, last)->timestamp);
    }

    place = {};
    if ((timestamp <= 0 ? seek_to_start() : seek_to_picture(seek_target)) < 0 || input_format_context->pb->error) return false;
    // which are without sound
    place.searched = true;

    while (true) {
      packet = av_packet_alloc();
      int ret = read_packet(packet);
      if (ret < 0) {
        if (ret == AVERROR_EXIT) return false;
        if (ret == AVERROR_EOF) {
          // deliberately does NOT flush or write a trailer the way the remuxing read() path does. Running
          // off the end while hunting a keyframe says nothing about the output, and finalizing a muxer
          // from here is the one way this path could ever damage a remux. It now only reads.
          av_packet_free(&packet);
          break;
        }
        av_packet_free(&packet);
        break;
      }

      // only the video stream can carry the keyframe, so this needs no output stream map at all
      if (packet->stream_index != video_stream_index) {
        av_packet_free(&packet);
        continue;
      }

      AVStream* in_stream = input_format_context->streams[packet->stream_index];

      bool is_keyframe = packet->flags & AV_PKT_FLAG_KEY;

      duration += packet->duration * av_q2d(in_stream->time_base);

      if (is_keyframe) {
        pos = packet->pos;
        // one that comes first after a jump in a recording can lack its time
        pts = packet_ms(packet) < INFINITY ? packet_ms(packet) / 1000 : timestamp;
        duration = packet->duration * av_q2d(in_stream->time_base);
        break;
      } else {
        av_packet_unref(packet);
        av_packet_free(&packet);
        continue;
      }
    }

    // The loop can exit at EOF/error with the packet already freed.
    return packet && packet->data && packet->size > 0;
  }

  /** How much of the film the pictures that wait are. */
  double queued_seconds() {
    const auto& queue = video_packets.packets;
    return queue.empty() ? 0 : (newest_ms - packet_ms(queue.front().get())) / 1000;
  }

  // The two readers share one cursor. A packet that finds the queue of its reader full waits beside it.
  int queue_packet(bool looking = false) {
    if (demux_eof) return AVERROR_EOF;
    for (;;) {
      Packet pkt = std::move(blocked_packet);
      if (!pkt) {
        pkt.reset(av_packet_alloc());
        if (!pkt) throw bad_alloc();
        int ret = read_packet(pkt.get());
        if (ret == AVERROR_EOF) demux_eof = true;
        if (ret < 0) return ret;
        note_picture(pkt.get());
        if (const double time = pkt->stream_index == video_stream_index ? packet_ms(pkt.get()) : INFINITY; time < INFINITY) {
          // The packets of a film without a frame rate, as browsers record, all say that they last a millisecond.
          if (newest_ms > -INFINITY) step += (max(0.0, time - newest_ms) - step) / 64;
          newest_ms = max(newest_ms, time);
          newest_pos = max<double>(newest_pos, pkt->pos);
        }
        // Half a picture. Only the first half has a time in many recordings, and without it the decoder takes the other half for
        // one of the next picture.
        auto* stream = input_format_context->streams[pkt->stream_index];
        if (pkt->stream_index == video_stream_index && stream->codecpar->codec_id == AV_CODEC_ID_H264)
          if (auto* parser = av_stream_get_parser(stream))
            keep_all |= parser->picture_structure == AV_PICTURE_STRUCTURE_TOP_FIELD ||
              parser->picture_structure == AV_PICTURE_STRUCTURE_BOTTOM_FIELD;
      }
      int index = pkt->stream_index;
      bool is_video = index == video_stream_index;
      if (!is_video && index != audio_index &&
          input_format_context->streams[index]->codecpar->codec_type != AVMEDIA_TYPE_SUBTITLE) continue;
      const bool more = is_video && (looking || queued_seconds() < 1);
      if ((is_video ? video_packets : audio_packets).push(pkt, more ? MOST_QUEUE_BYTES : QUEUE_BYTES)) return 0;
      blocked_packet = std::move(pkt);
      return AVERROR(ENOBUFS);
    }
  }

  int next_packet(bool video, AVPacket*& out) {
    PacketQueue& own = video ? video_packets : audio_packets;
    while (own.packets.empty())
      if (int ret = queue_packet(); ret < 0) return ret;
    out = own.pop();
    return 0;
  }

  // A video packet without a time counts as after all others, and is never late.
  double packet_ms(const AVPacket* pkt) {
    const int64_t time = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
    if (time == AV_NOPTS_VALUE) return INFINITY;
    return content_seconds(time, input_format_context->streams[pkt->stream_index]->time_base) * 1000;
  }

  /**
   * Some formats, RealMedia among them, take the end of a film that was cut off for an error. And some say nothing of a read that
   * failed: Matroska goes on seconds later.
   */
  int read_frame(AVPacket* pkt) {
    int ret;
    while ((ret = av_read_frame(input_format_context, pkt)) == AVERROR(EAGAIN));
    const auto* input = input_format_context->pb;
    if (input->error) {
      av_packet_unref(pkt);
      return input->error;
    }
    return ret >= 0 || !input->eof_reached ? ret : AVERROR_EOF;
  }

  /**
   * A read that failed or was cancelled leaves both of these set, and avio_seek clears neither. avio_read returned the error in place of EOF,
   * so the end of the file read as cancelled and the trailer was never written. With eof_reached, avio_seek refuses to go a short way
   * forward, so a seek that replaced another one failed as cancelled. A jump that has the error again did not get there, whatever FFmpeg
   * says: where the way of the format fails it takes another.
   */
  void forget_failed_read() {
    input_format_context->pb->error = 0;
    input_format_context->pb->eof_reached = 0;
  }

  /**
   * The place in a recording that comes before a time, by no more than the given number of bytes as far as one can tell. It goes by how much
   * of the film lies before that time, and then by the pictures it finds. FFmpeg's own search is after the very packet, and reads in 10 to 40
   * places.
   */
  int64_t place_before(int64_t time, int64_t bytes) {
    const auto base = input_format_context->streams[video_stream_index]->time_base;
    int64_t from = offset_in(base), from_pos = 0, to_pos = input_length;
    int64_t to = max(time, from + av_rescale_q(max<int64_t>(0, input_format_context->duration), AV_TIME_BASE_Q, base)) + 1;
    for (int tries = 0;; ++tries) {
      const int64_t ahead = av_rescale(time - from, to_pos - from_pos, to - from);
      if (ahead <= bytes || to_pos - from_pos <= bytes) return from_pos;
      // halves what is left where some parts of a film have far more bytes than others
      const int64_t pos = from_pos + (tries < 5 ? ahead - bytes * 3 / 4 : (to_pos - from_pos) / 2);
      Packet pkt(av_packet_alloc());
      if (!pkt) throw bad_alloc();
      int ret = go_to(pos);
      while (ret >= 0 && (ret = read_frame(pkt.get())) >= 0 && (pkt->stream_index != video_stream_index || pkt->dts == AV_NOPTS_VALUE)) av_packet_unref(pkt.get());
      if (ret == AVERROR_EXIT) return ret;
      if (ret >= 0 && pkt->dts <= time) {
        from = pkt->dts;
        from_pos = pos;
      } else {
        if (ret >= 0) to = pkt->dts;
        to_pos = pos;
      }
    }
  }

  /** Leaves out the first bytes there, since FFmpeg goes back by a few from where it begins, to find the start of a Blu-ray packet. */
  int go_to(int64_t pos) {
    const int ret = av_seek_frame(input_format_context, -1, pos, AVSEEK_FLAG_BYTE);
    if (ret >= 0 && pos) avio_skip(input_format_context->pb, 16);
    return ret;
  }

  /**
   * Reads up to the target, and leaves the last keyframe before it to read_packet() with what comes behind that. Gives 1 for one, 0 for none,
   * or an error. Without a look the first keyframe is the one. In a recording it begins anywhere, reads up to the picture at `until`, and sets
   * that to the first one that it has read as a whole and whose place is known: one without a time can have the rest of another before it.
   */
  int keep_keyframe(int64_t target, bool look, int64_t* until = nullptr) {
    place = {};
    const int64_t end = until ? *until : INT64_MAX;
    for (bool found = false, first = true;;) {
      Packet pkt(av_packet_alloc());
      if (!pkt) throw bad_alloc();
      const int ret = read_frame(pkt.get());
      if (ret == AVERROR_EXIT) return ret;
      // the end of the film, or of what can be read of it
      if (ret < 0) return found;
      bool passed = false;
      if (pkt->stream_index == video_stream_index) {
        const bool key = pkt->flags & AV_PKT_FLAG_KEY;
        const int64_t time = key && pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
        if (until && exchange(first, false) && time == AV_NOPTS_VALUE) continue;
        if (until && *until == end && pkt->pos >= 0) *until = pkt->pos;
        passed = time > target || pkt->pos >= end;
        if (passed && !found) return 0;
        if (key && !passed) {
          found = true;
          // what a jump to this one would not have read
          if (look) place.packets.erase(remove_if(place.packets.begin(), place.packets.end(), [&, time = packet_ms(pkt.get())](const Packet& before) {
            return before->stream_index == video_stream_index || packet_ms(before.get()) < time;
          }), place.packets.end());
        }
        if (!found) continue;
      }
      place.packets.push_back(std::move(pkt));
      if (found && (passed || !look)) return 1;
    }
  }

  /**
   * Goes to the last keyframe at or before the target, and leaves it to read_packet() with what has been read behind it. An index leads
   * there. A recording has none, so this looks through what comes before the target, one part after the other. An AVI without one is known
   * only as far as it has been read, so this reads on from there.
   */
  int seek_to_picture(int64_t target) {
    auto* stream = input_format_context->streams[video_stream_index];
    if (is_recording()) {
      // as much as one read gives, or a second of film
      const int64_t bytes = max<int64_t>(buffer_size, input_format_context->bit_rate / 8);
      int64_t until = INT64_MAX;
      for (int64_t pos = place_before(target, bytes);; pos = max<int64_t>(0, pos - bytes * 9 / 10)) {
        if (pos < 0) return pos;
        if (const int ret = go_to(pos); ret < 0) return ret;
        if (const int ret = keep_keyframe(target, true, &until)) return min(ret, 0);
        if (!pos) break;
      }
    } else {
      const int64_t start = offset_in(stream->time_base), second = max<int64_t>(1, av_rescale_q(1, {1, 1}, stream->time_base));
      for (int64_t back = 0;; back = max(second, back * 2)) {
        const int64_t from = max(start, target - back);
        if (const int ret = av_seek_frame(input_format_context, video_stream_index, from, AVSEEK_FLAG_BACKWARD); ret < 0) return ret;
        const bool look = back || (!strcmp(input_format_context->iformat->name, "avi") && av_index_search_timestamp(stream, target, AVSEEK_FLAG_ANY) < 0);
        if (const int ret = keep_keyframe(target, look)) return min(ret, 0);
        if (from == start) break;
      }
    }
    place = {};
    return seek_to_start();
  }

  int read_packet(AVPacket* pkt) {
    if (audio_index >= 0 && video_stream_index >= 0 && !exchange(place.searched, true))
      if (const int ret = find_sound(); ret < 0) return ret;
    for (;;) {
      if (place.packets.empty()) {
        if (const int ret = read_frame(pkt); ret < 0) return ret;
      } else {
        av_packet_move_ref(pkt, place.packets.front().get());
        place.packets.pop_front();
      }
      const bool picture = pkt->stream_index == video_stream_index;
      if (picture && pkt->pos >= place.keyframe) place.keyframe = -1;
      if (place.keyframe < 0 || (!picture && packet_ms(pkt) >= place.sound_from)) return 0;
      av_packet_unref(pkt);
    }
  }

  /**
   * FFmpeg's muxer waits for a picture only until it holds 10 s of sound. So a film from an encoder that keeps more pictures to
   * itself, as SVT-AV1 does on many cores, has its sound seconds ahead of them in the file, and what follows a keyframe lacks the
   * sound of the next seconds. This goes back until the sound of the keyframe is there, and has the pictures before it left out.
   */
  int find_sound() {
    const auto base = input_format_context->streams[video_stream_index]->time_base;
    const auto* track = input_format_context->streams[audio_index];
    const double target = heard_from * 1000;
    for (double from = target; from > target - 30000;) {
      double keyframe = INFINITY, picture = -INFINITY, sound = INFINITY;
      int64_t pos = -1;
      int pictures = 0;
      size_t at = 0;
      bool ended = false;
      // no further than read() goes in any case, but at 5 pictures a second or fewer up to as many as an encoder keeps to itself
      while (picture == -INFINITY || (pos >= 0 && sound == INFINITY &&
             (picture < keyframe + FRAGMENT_SECONDS * 1000 || (pictures < 60 && picture - keyframe >= (pictures - 1) * 200)))) {
        if (at == place.packets.size()) {
          Packet next(av_packet_alloc());
          if (!next) throw bad_alloc();
          const int ret = read_frame(next.get());
          if ((ended = ret == AVERROR_EOF)) break;
          if (ret < 0) return ret;
          place.packets.push_back(std::move(next));
        }
        const auto* pkt = place.packets[at++].get();
        const double time = packet_ms(pkt);
        if (pkt->stream_index == audio_index) sound = min(sound, time);
        if (pkt->stream_index == video_stream_index) {
          if (picture == -INFINITY && time < INFINITY && pkt->flags & AV_PKT_FLAG_KEY) {
            keyframe = time;
            pos = pkt->pos;
          }
          picture = max(picture, time);
          ++pictures;
        }
      }
      // a trimmed film has pictures from before 0, which nobody sees and which have no sound
      if (from == target) place.sound_from = min(max(keyframe, 0.0), target);
      // it is here, or there is no keyframe to begin with, or it has ended
      if (sound < place.sound_from + 500 || pos < 0 || (sound == INFINITY && from < target)) break;
      sound_ahead |= sound < INFINITY && sound > picture + 500;
      // all of it, where the encoder kept every picture of a slide show to itself. FFmpeg has met the first of it on the way to them
      sound_ahead |= keyframe < 500 && (sound < INFINITY || ended) && track->start_time != AV_NOPTS_VALUE
        && content_seconds(track->start_time, track->time_base) < sound / 1000 - 0.5;
      if (!sound_ahead) break;

      // as far as the sound is ahead, or those 10 s where none comes
      const double before = min(from, keyframe) - clamp(sound - keyframe, 500.0, 10000.0);
      // only the index of the sound leads to what lies before the first picture, and an empty track has none
      if (before <= 0 && !avformat_index_get_entries_count(track) && !is_realmedia()) break;
      if (from == target) place.keyframe = pos;
      place.packets.clear();
      from = before;
      // which in a RealMedia film can also lead behind it
      if (from <= 0) {
        const int ret = av_seek_frame(input_format_context, audio_index, offset_in(track->time_base), AVSEEK_FLAG_BACKWARD);
        return is_realmedia() && (ret < 0 || avio_tell(input_format_context->pb) > pos) ? seek_to_start() : ret;
      }
      const int64_t earlier = offset_in(base) + av_rescale_q(from * 1000, AV_TIME_BASE_Q, base);
      if (const int ret = av_seek_frame(input_format_context, video_stream_index, earlier, AVSEEK_FLAG_BACKWARD); ret < 0) return ret;
    }
    return 0;
  }

  /** Of a packet as the input hands it out, before `to_content_time()`. */
  void note_picture(const AVPacket* pkt) {
    const double time = pkt->stream_index == video_stream_index ? packet_ms(pkt) / 1000 : INFINITY;
    if (time == INFINITY) return;
    if (time - newest_picture > JOIN) {
      unseen_from = newest_picture;
      unseen_until = time;
    }
    newest_picture = max(newest_picture, time);
  }

  /**
   * When the first picture that the sound has not passed at `from_ms` would come more than LATE_MS late, the decoder goes on
   * from the last keyframe the sound has passed. When that is too late as well, and the next keyframe comes before the
   * decoder has caught up, it goes on from that one, and the picture stands still until then. The packets it reads for that
   * stay queued, so the next call looks further.
   */
  int catch_up(double from_ms, double started) {
    auto& queue = video_packets.packets;
    int ret = 0;
    // up to a seek target as well, since what lies before it is left out only where a later one is known
    while (newest_ms < max(from_ms, seek_ms) && (ret = queue_packet()) >= 0);
    double behind = queue.empty() ? 0 : from_ms - packet_ms(queue.front().get());
    // milliseconds of work for a millisecond of film
    const double pace = cost / step;
    size_t dropped = 0;
    const bool look = !jumped && behind * pace > LATE_MS;
    // reading takes time, going through what has been read next to none
    const auto* input = input_format_context->pb;
    const int64_t bytes = input->bytes_read;
    for (size_t i = 1; look; ++i) {
      while (i >= queue.size() && (input->bytes_read == bytes || emscripten_get_now() - started < BUSY_MS) &&
             (ret = queue_packet(true)) >= 0);
      // the packets after one that sets up the decoder anew need it
      if (i >= queue.size() || av_packet_get_side_data(queue[i - 1].get(), AV_PKT_DATA_NEW_EXTRADATA, nullptr)) break;
      const double ahead = packet_ms(queue[i].get()) - from_ms;
      // the pictures from a keyframe on could not be told from those before it without its time
      if (ahead == INFINITY) continue;
      const double catching_up = pace < 1 ? behind * pace / (1 - pace) : INFINITY;
      if (ahead > 0 && (behind * pace <= LATE_MS || ahead > catching_up)) break;
      if (!(queue[i]->flags & AV_PKT_FLAG_KEY)) continue;
      behind = -ahead;
      dropped = i;
    }
    if (dropped) {
      while (dropped--) Packet(video_packets.pop());
      flush_video_decoder();
      av_frame_unref(video_frame);
      av_frame_free(&earlier_frame);
      seek_ms = max(seek_ms, packet_ms(queue.front().get()));
      jumped = true;
    }
    return ret == AVERROR_EOF || ret == AVERROR(ENOBUFS) ? 0 : min(ret, 0);
  }

  /**
   * Before a jump. These have no flush in FFmpeg: where the next picture says that nothing has changed, they would show what was there
   * before, and SVQ3 hands that out as a picture of its own.
   */
  void flush_video_decoder() {
    switch (video_decoder_avc->id) {
      case AV_CODEC_ID_CINEPAK:
      case AV_CODEC_ID_INDEO2:
      case AV_CODEC_ID_INDEO3:
      case AV_CODEC_ID_INDEO4:
      case AV_CODEC_ID_INDEO5:
      case AV_CODEC_ID_MSVIDEO1:
      case AV_CODEC_ID_SVQ3:
        avcodec_free_context(&video_decoder_avcc);
        if (!open_video_decoder()) throw runtime_error("Could not open the video decoder again");
        break;
      default:
        avcodec_flush_buffers(video_decoder_avcc);
    }
  }

  void reset_video() {
    video_packets = {};
    audio_packets = {};
    blocked_packet.reset();
    place = {};
    demux_eof = false;
    jumped = false;
    newest_ms = -INFINITY;
    newest_pos = 0;
    next_frame_ms = 0;
    if (video_frame) av_frame_unref(video_frame);
    av_frame_free(&earlier_frame);
    if (video_decoder_avcc) {
      flush_video_decoder();
      // the HEVC decoder keeps the pictures it had ready
      while (video_frame && avcodec_receive_frame(video_decoder_avcc, video_frame) >= 0) av_frame_unref(video_frame);
    }
  }

  static bool is_drawable(const AVPixFmtDescriptor* desc) {
    return desc && desc->nb_components == 3 && (desc->comp[0].depth == 8 || desc->comp[0].depth == 10) &&
      !(desc->flags & (AV_PIX_FMT_FLAG_RGB | AV_PIX_FMT_FLAG_BE)) &&
      desc->comp[0].plane == 0 && desc->comp[1].plane == 1 && desc->comp[2].plane == 2 &&
      desc->log2_chroma_w <= 1 && desc->log2_chroma_h <= desc->log2_chroma_w;
  }

  // Full-range BT.709 screen recordings. Use the same 16-bit fixed-point
  // coefficients for groups of four pixels and the scalar tail. Chroma is centred at 128.
  static void convert_rgb(const AVFrame* src, AVFrame* dst) {
    for (int row = 0; row < src->height; ++row) {
      const auto* g = src->data[0] + row * src->linesize[0];
      const auto* b = src->data[1] + row * src->linesize[1];
      const auto* r = src->data[2] + row * src->linesize[2];
      auto* y = dst->data[0] + row * dst->linesize[0];
      auto* u = dst->data[1] + row * dst->linesize[1];
      auto* v = dst->data[2] + row * dst->linesize[2];
      int x = 0;
      const auto convert = [&](auto red, auto green, auto blue, auto put) {
        const auto rg = red - green, bg = blue - green;
        constexpr int bias = (128 << 16) + (1 << 15);
        put(y + x, (green * 65536 + 13933 * rg + 4732 * bg + 32768) >> 16);
        put(u + x, (32768 * bg - 7509 * rg + bias) >> 16);
        put(v + x, (32768 * rg - 3005 * bg + bias) >> 16);
      };
#ifdef __wasm_simd128__
      using Bytes = uint8_t __attribute__((vector_size(4)));
      using Pixels = int __attribute__((vector_size(16)));
      const auto get = [](const uint8_t* ptr) {
        Bytes data;
        memcpy(&data, ptr, sizeof data);
        return __builtin_convertvector(data, Pixels);
      };
      for (; x + 4 <= src->width; x += 4)
        convert(get(r + x), get(g + x), get(b + x), [](uint8_t* ptr, Pixels values) {
          const Bytes data = __builtin_convertvector(__builtin_elementwise_min(values, Pixels{255,255,255,255}), Bytes);
          memcpy(ptr, &data, sizeof data);
        });
#endif
      for (; x < src->width; ++x)
        convert(int(r[x]), int(g[x]), int(b[x]), [](uint8_t* ptr, int value) { *ptr = min(255, value); });
    }
  }

  /** Old formats have layouts that the caller gets no picture in, such as the 4:1:1 of a camcorder's tape. It gets the closest one. */
  void make_drawable(AVFrame* frame) {
    const auto format = static_cast<AVPixelFormat>(frame->format);
    const auto* desc = av_pix_fmt_desc_get(format);
    if (is_drawable(desc)) return;
    static constexpr AVPixelFormat LAYOUTS[] = {
      AV_PIX_FMT_YUV420P, AV_PIX_FMT_YUV422P, AV_PIX_FMT_YUV444P, AV_PIX_FMT_YUV420P10, AV_PIX_FMT_YUV422P10, AV_PIX_FMT_YUV444P10, AV_PIX_FMT_NONE,
    };
    AVFrame* drawable = av_frame_alloc();
    if (!drawable) throw bad_alloc();
    drawable->format = avcodec_find_best_pix_fmt_of_list(LAYOUTS, format, 0, nullptr);
    drawable->width = frame->width;
    drawable->height = frame->height;
    const bool full = frame->color_range == AVCOL_RANGE_JPEG;
    const bool planar_rgb = format == AV_PIX_FMT_GBRP && full && drawable->format == AV_PIX_FMT_YUV444P;
    if (desc->flags & AV_PIX_FMT_FLAG_PAL) frame->colorspace = AVCOL_SPC_SMPTE170M;
    else if (desc->flags & AV_PIX_FMT_FLAG_RGB) frame->colorspace = AVCOL_SPC_BT709;
    if (av_frame_copy_props(drawable, frame) < 0 || av_frame_get_buffer(drawable, planar_rgb ? 1 : 0) < 0) {
      av_frame_free(&drawable);
      throw bad_alloc();
    }
    if (planar_rgb) {
      convert_rgb(frame, drawable);
    } else {
      if (!layout_context && (layout_context = sws_alloc_context())) {
        // Chroma is at the first of the pixels that share it. The cached context takes these settings over.
        for (const char* side : { "src_h_chr_pos", "dst_h_chr_pos" }) av_opt_set_int(layout_context, side, 0, 0);
      }
      layout_context = sws_getCachedContext(layout_context, frame->width, frame->height, format, frame->width, frame->height,
        static_cast<AVPixelFormat>(drawable->format), SWS_BILINEAR, nullptr, nullptr, nullptr);
      // swscale also uses the requested matrix when it expands a palette in FFmpeg 9.
      const int* matrix = sws_getCoefficients(desc->flags & AV_PIX_FMT_FLAG_PAL ? SWS_CS_ITU601 : SWS_CS_ITU709);
      if (layout_context) sws_setColorspaceDetails(layout_context, matrix, full, matrix, full, 0, 1 << 16, 1 << 16);
      if (!layout_context || sws_scale(layout_context, frame->data, frame->linesize, 0, frame->height, drawable->data, drawable->linesize) < 0) {
        av_frame_free(&drawable);
        throw runtime_error("Could not convert a picture");
      }
    }
    av_frame_unref(frame);
    av_frame_move_ref(frame, drawable);
    av_frame_free(&drawable);
  }

  // Probe metadata can be incomplete. Decoded frames are authoritative, including
  // mid-stream changes of size, bit depth, chroma layout or colour signalling.
  val video_format(const AVFrame* frame = nullptr) {
    auto* par = input_format_context->streams[video_stream_index]->codecpar;
    auto format = static_cast<AVPixelFormat>(frame ? frame->format : par->format);
    const AVPixFmtDescriptor* desc = av_pix_fmt_desc_get(format);
    int depth = desc ? desc->comp[0].depth : par->bits_per_raw_sample;
    int x = desc ? desc->log2_chroma_w : 1;
    int y = desc ? desc->log2_chroma_h : 1;
    if (frame && !is_drawable(desc)) throw runtime_error("Expected planar 8-bit or 10-bit YUV 420, 422 or 444");

    auto range = frame ? frame->color_range : par->color_range;
    auto name = [](const char* value) { return string(value ? value : "unknown"); };
    const Colours colours = frame ? Colours::of(frame).or_else(container_colours) : Colours::of(par);
    const AVRational shape = pixel_shape(frame);
    val info = val::object();
    info.set("width", frame ? frame->width : par->width);
    info.set("height", frame ? frame->height : par->height);
    info.set("bitDepth", depth);
    info.set("chromaSubsampling", string(y ? "420" : x ? "422" : "444"));
    info.set("colorRange", string(range == AVCOL_RANGE_JPEG ? "full" : "limited"));
    info.set("colorMatrix", name(av_color_space_name(colours.matrix)));
    info.set("colorPrimaries", name(av_color_primaries_name(colours.primaries)));
    info.set("colorTransfer", name(av_color_transfer_name(colours.transfer)));
    info.set("sarNum", shape.num > 0 ? shape.num : 1);
    info.set("sarDen", shape.num > 0 ? shape.den : 1);
    return info;
  }

  // 0/1 when unknown. The container goes first, but Matroska without a display size reads as square pixels, which must
  // not hide what the stream says. For a film with a half for each eye FFmpeg makes the container's shape twice as wide or high.
  AVRational pixel_shape(const AVFrame* frame = nullptr) {
    auto* stream = input_format_context->streams[video_stream_index];
    auto* par = stream->codecpar;
    auto own = frame && frame->sample_aspect_ratio.num > 0 ? frame->sample_aspect_ratio : par->sample_aspect_ratio;
    auto shape = av_guess_sample_aspect_ratio(input_format_context, stream, const_cast<AVFrame*>(frame));
    if (av_packet_side_data_get(par->coded_side_data, par->nb_coded_side_data, AV_PKT_DATA_STEREO3D) ||
        (shape.num == shape.den && own.num > 0 && own.den > 0)) shape = own;
    // no film has a shape beyond these, and Chrome refuses a picture of more than 32767 pixels
    const double ratio = av_q2d(shape);
    return ratio >= 0.1 && ratio <= 10 ? shape : AVRational{0, 1};
  }

  // From the two terms of the display matrix that mirroring left to right leaves alone: av_display_rotation_get reads
  // half a turn from a picture that is only mirrored.
  int rotation() {
    auto* par = input_format_context->streams[video_stream_index]->codecpar;
    auto* side = av_packet_side_data_get(par->coded_side_data, par->nb_coded_side_data, AV_PKT_DATA_DISPLAYMATRIX);
    if (!side || side->size < 9 * sizeof(int32_t)) return 0;
    auto* matrix = reinterpret_cast<const int32_t*>(side->data);
    return (lround(atan2(matrix[1], matrix[4]) / M_PI_2) & 3) * 90;
  }

  val video_info() {
    auto* stream = input_format_context->streams[video_stream_index];
    auto rate = av_guess_frame_rate(input_format_context, stream, nullptr);
    fps = rate.num > 0 && rate.den > 0 ? av_q2d(rate) : 0;
    val info = video_format();
    info.set("codec", string(avcodec_get_name(stream->codecpar->codec_id)));
    info.set("fps", fps);
    info.set("rotation", rotation());
    info.set("duration", duration_in_seconds());
    return info;
  }

  val read_video(val read_function, int max_frames, double until_ms, double from_ms, val emit) {
    if (!software || !video_frame) throw runtime_error("readVideo requires init with video: 'software'");
    read_data_function = read_function;
    forget_failed_read();
    const auto base = input_format_context->streams[video_stream_index]->time_base;
    const bool following = from_ms > -INFINITY;
    const double started = emscripten_get_now();
    bool spent = false;
    int ret = following ? catch_up(from_ms, started) : 0;
    if (ret < 0 && ret != AVERROR_EXIT) throw runtime_error(ffmpegErrStr(ret));
    int count = 0;
    const auto lasts = [&](const AVFrame* f) { return f->duration > 0 ? f->duration * av_q2d(base) * 1000 : fps > 0 ? 1000 / fps : 0; };
    /** Returns whether the reader takes no more. */
    const auto hand_out = [&](AVFrame* f, double pts_ms) {
      // A seek can decode an entire group to reach its target. Only the picture we keep needs conversion.
      make_drawable(f);
      val info = video_format(f);
      info.set("ptsMs", pts_ms);
      info.set("durationMs", lasts(f));
      info.set("generation", generation);
      info.set("afterGap", exchange(jumped, false));
      ++count;
      // The callback copies the visible rows synchronously before unref or
      // the next allocation can invalidate a view into the growing wasm heap.
      return emit(info, uintptr_t(f->data[0]), uintptr_t(f->data[1]), uintptr_t(f->data[2]),
                  f->linesize[0], f->linesize[1], f->linesize[2]).as<bool>();
    };
    while (count < max_frames && ret >= 0) {
      // A frame held at the exclusive time limit is already out of the decoder.
      if (!video_frame->data[0]) {
        ret = avcodec_receive_frame(video_decoder_avcc, video_frame);
        if (ret == AVERROR_EOF && refusals >= 0) throw runtime_error("Video packet: " + ffmpegErrStr(AVERROR_INVALIDDATA));
        if (ret == AVERROR_EOF) {
          if (earlier_frame) hand_out(earlier_frame, earlier_ms);
          av_frame_free(&earlier_frame);
          break;
        }
        if (ret == AVERROR(EAGAIN)) {
          if (spent) { ret = 0; break; }
          AVPacket* pkt = nullptr;
          ret = next_packet(true, pkt);
          if (ret == AVERROR_EXIT || ret == AVERROR(ENOBUFS)) break;
          if (ret < 0 && ret != AVERROR_EOF) throw runtime_error(ffmpegErrStr(ret));
          const double before = emscripten_get_now();
          // Once a later one is due. Pictures can be seconds apart.
          const double due = seek_ms > 0 ? seek_ms : from_ms + before - started, time = pkt ? packet_ms(pkt) : INFINITY;
          const auto& queue = video_packets.packets;
          const bool late = following && time < due && any_of(queue.begin(), queue.end(), [&](const Packet& next) {
            const double next_ms = packet_ms(next.get());
            return next_ms > time && next_ms <= due;
          });
          video_decoder_avcc->skip_frame = late && !keep_all ? AVDISCARD_NONREF : AVDISCARD_DEFAULT;
          // A null packet at input EOF starts the drain. Keep receiving across
          // batch boundaries until the decoder itself returns EOF.
          ret = avcodec_send_packet(video_decoder_avcc, pkt);
          av_packet_free(&pkt);
          const double after = emscripten_get_now();
          if (late && ret >= 0) cost += (after - before - cost) / 16;
          spent = following && after - started > BUSY_MS;
          if (ret >= 0) continue;
        }
        if (ret < 0) {
          // FFmpeg's own decoder of AV1 needs a graphics card, so such a film fails at once
          if (++refusals > 300 || video_decoder_avc->id == AV_CODEC_ID_AV1) throw runtime_error("Video packet: " + ffmpegErrStr(ret));
          ret = 0;
          continue;
        }
        refusals = INT_MIN;
      }
      const double pts_ms = video_frame->best_effort_timestamp == AV_NOPTS_VALUE
        ? next_frame_ms : content_seconds(video_frame->best_effort_timestamp, base) * 1000;
      bool full = false;
      // Matroska rounds to a millisecond, so this one can be the one of that time
      if (earlier_frame && pts_ms > seek_ms + 1) {
        full = hand_out(earlier_frame, earlier_ms);
        av_frame_free(&earlier_frame);
        if (full) break;
        continue;
      }
      if (pts_ms >= until_ms) break;
      next_frame_ms = pts_ms + lasts(video_frame);
      if (pts_ms + 0.001 >= seek_ms) {
        av_frame_free(&earlier_frame);
        seek_ms = 0;
        full = hand_out(video_frame, pts_ms);
      } else if (pts_ms >= 0) {
        if (!earlier_frame && !(earlier_frame = av_frame_alloc())) throw bad_alloc();
        swap(earlier_frame, video_frame);
        earlier_ms = pts_ms;
      } else {
        av_frame_free(&earlier_frame);
      }
      av_frame_unref(video_frame);
      if (full) break;
    }
    read_data_function = val::undefined();
    val result = val::object();
    result.set("finished", ret == AVERROR_EOF);
    result.set("cancelled", ret == AVERROR_EXIT);
    result.set("backpressure", ret == AVERROR(ENOBUFS));
    result.set("generation", generation);
    result.set("pts", max(0.0, newest_ms / 1000));
    result.set("offset", newest_pos);
    return result;
  }

  // HEVC marks a picture as unused for the pictures of its own temporal layer. Those of a higher layer may still need it.
  static bool has_temporal_layers(const AVCodecParameters* par) {
    if (par->codec_id != AV_CODEC_ID_HEVC) return false;
    const uint8_t* data = par->extradata;
    if (par->extradata_size > 22 && data[0] == 1) return (data[21] >> 3 & 7) != 1;
    int size = 0;
    const uint8_t* sps = data ? find_annexb_nal(data, par->extradata_size, 33, true, &size) : nullptr;
    return size < 3 || (sps[2] >> 1 & 7) > 0;
  }

  bool open_video_decoder() {
    if (video_decoder_avcc) return true;

    AVStream* video_stream = input_format_context->streams[video_stream_index];
    keep_all = has_temporal_layers(video_stream->codecpar);
    video_decoder_avc = avcodec_find_decoder(video_stream->codecpar->codec_id);
    if (!video_decoder_avc) return false;

    video_decoder_avcc = avcodec_alloc_context3(video_decoder_avc);
    if (!video_decoder_avcc) return false;

    video_decoder_avcc->thread_count = 1;
    // or what a film cuts off at the left is shown, up to the next address FFmpeg would like a row to start at
    video_decoder_avcc->flags |= AV_CODEC_FLAG_UNALIGNED;
    video_decoder_avcc->pkt_timebase = video_stream->time_base;
    if (avcodec_parameters_to_context(video_decoder_avcc, video_stream->codecpar) < 0
        || avcodec_open2(video_decoder_avcc, video_decoder_avc, nullptr) < 0) {
      avcodec_free_context(&video_decoder_avcc);
      video_decoder_avcc = nullptr;
      return false;
    }
    return true;
  }

  ThumbnailReadResult read_keyframe(emscripten::val read_function, double timestamp) {
    read_data_function = read_function;

    av_packet_free(&packet);

    ThumbnailReadResult result;

    if (!seek_to_keyframe(timestamp)) {
      result.cancelled = true;
      read_data_function = val::undefined();
      return result;
    }

    result.data = output_bytes(packet->data, packet->size);
    result.offset = pos;
    result.pts = pts;
    result.duration = duration;
    result.cancelled = false;

    read_data_function = val::undefined();
    return result;
  }

  /**
   * Decode that keyframe to RGBA here instead of handing the compressed packet out for WebCodecs to decode.
   * The build already carries the h264 and hevc decoders and swscale, so this needs no new dependency, and
   * it is what runs on a browser with no WebCodecs at all (Firefox for Android).
   *
   * Same instance-level caveat as read_keyframe: this seeks BACKWARD on the input, which the output muxer
   * cannot follow, so it must only ever run on a remuxer dedicated to thumbnails. Ripple gives it one by
   * calling makeRemuxer separately, and every call there stands up its own worker and its own Remuxer.
   */
  ThumbnailDecodeResult decode_keyframe(emscripten::val read_function, double timestamp, int out_width, int out_height) {
    read_data_function = read_function;

    av_packet_free(&packet);

    ThumbnailDecodeResult result;
    result.width = 0;
    result.height = 0;
    result.pts = 0;
    result.duration = 0;
    result.cancelled = true;

    if (out_width <= 0 || out_height <= 0 || !seek_to_keyframe(timestamp) || !open_video_decoder()) {
      read_data_function = val::undefined();
      return result;
    }

    AVFrame* frame = av_frame_alloc();
    if (!frame) {
      read_data_function = val::undefined();
      return result;
    }

    const auto decode = [&](std::initializer_list<AVPacket*> packets) {
      // a previous call left the decoder drained, and this one starts from its own seek regardless
      flush_video_decoder();
      for (auto* pkt : packets) if (const int ret = avcodec_send_packet(video_decoder_avcc, pkt); ret < 0) return ret;
      // a decoder can hold its first frame back until it is told no more packets are coming
      avcodec_send_packet(video_decoder_avcc, nullptr);
      return avcodec_receive_frame(video_decoder_avcc, frame);
    };
    int ret = decode({ packet });
    // many recordings have a packet for each half of a picture
    if (ret == AVERROR_EOF) {
      Packet half(av_packet_alloc());
      while ((ret = read_packet(half.get())) >= 0 && half->stream_index != video_stream_index) av_packet_unref(half.get());
      if (ret >= 0) ret = decode({ packet, half.get() });
    }

    if (ret < 0 || frame->width <= 0 || frame->height <= 0) {
      av_frame_free(&frame);
      read_data_function = val::undefined();
      return result;
    }

    thumbnail_sws = sws_getCachedContext(
      thumbnail_sws, frame->width, frame->height, (AVPixelFormat)frame->format,
      // for an odd width it is this exact anyway
      out_width, out_height, AV_PIX_FMT_RGBA, SWS_BILINEAR | SWS_ACCURATE_RND | SWS_FULL_CHR_H_INT, nullptr, nullptr, nullptr
    );

    if (!thumbnail_sws) {
      av_frame_free(&frame);
      read_data_function = val::undefined();
      return result;
    }

    // swscale assumes limited range BT.601 unless told. Untagged video follows the player: 709 above SD.
    AVColorSpace matrix = Colours::of(frame).or_else(container_colours).matrix;
    if (matrix == AVCOL_SPC_UNSPECIFIED) {
      matrix = frame->width >= 1280 || frame->height > 576 ? AVCOL_SPC_BT709 : AVCOL_SPC_SMPTE170M;
    }
    // An RGB source goes to YUV with the second matrix and back with the first, so both have to be the same. A palette goes there with BT.601.
    if (frame->format == AV_PIX_FMT_PAL8) matrix = AVCOL_SPC_SMPTE170M;
    const int* coefficients = sws_getCoefficients(matrix);
    sws_setColorspaceDetails(
      thumbnail_sws, coefficients, frame->color_range == AVCOL_RANGE_JPEG, coefficients, 1, 0, 1 << 16, 1 << 16
    );

    thumbnail_vector.resize((size_t)out_width * (size_t)out_height * 4);
    uint8_t* destination_data[4] = { thumbnail_vector.data(), nullptr, nullptr, nullptr };
    int destination_linesize[4] = { out_width * 4, 0, 0, 0 };

    if (sws_scale(thumbnail_sws, frame->data, frame->linesize, 0, frame->height, destination_data, destination_linesize) != out_height) {
      av_frame_free(&frame);
      read_data_function = val::undefined();
      return result;
    }
    result.data = vector_bytes(thumbnail_vector);
    result.width = out_width;
    result.height = out_height;
    result.pts = pts;
    result.duration = duration;
    result.cancelled = false;

    av_frame_free(&frame);
    read_data_function = val::undefined();
    return result;
  }

  /**
   * Open a file for thumbnails only: no output muxer, no encoder, no stream map, no header.
   *
   * That is not a saving, it is the point. readKeyframe seeks BACKWARD on the input, which an output muxer
   * cannot follow, so a remuxer that also serves thumbnails can only be kept safe by convention. With no
   * muxer to damage, it is safe by construction, and files whose audio the muxer refuses outright still
   * produce thumbnails.
   */
  ThumbnailInitResult init_thumbnail(emscripten::val read_function) {
    read_data_function = read_function;

    init_input();
    find_video_stream();

    if (video_stream_index < 0) {
      throw std::runtime_error("No video stream to take thumbnails from");
    }

    ThumbnailInitResult result;
    result.duration = duration_in_seconds();
    result.video_mime_type = video_mime_type;
    result.video_info = video_info();

    load_index(result);

    read_data_function = val::undefined();
    return result;
  }

  // The subtitle lines from the keyframe at or before `from` up to `to`, in seconds, of an instance that only makes thumbnails.
  ReadResult read_lines(emscripten::val read_function, double from, double to) {
    read_data_function = read_function;
    subtitles.clear();
    forget_failed_read();

    const AVRational base = input_format_context->streams[video_stream_index]->time_base;
    const int64_t end = av_rescale_q(to * AV_TIME_BASE, AV_TIME_BASE_Q, base);
    const int64_t target = offset_in(base) + av_rescale_q(from * AV_TIME_BASE, AV_TIME_BASE_Q, base);
    AVPacket* line = av_packet_alloc();
    int ret = av_seek_frame(input_format_context, video_stream_index, target, AVSEEK_FLAG_BACKWARD);
    while (ret >= 0 && (ret = av_read_frame(input_format_context, line)) >= 0) {
      to_content_time(line);
      if (line->stream_index == video_stream_index && line->dts != AV_NOPTS_VALUE && line->dts >= end) break;
      if (input_format_context->streams[line->stream_index]->codecpar->codec_type == AVMEDIA_TYPE_SUBTITLE) collect_lines(line);
      av_packet_unref(line);
    }
    av_packet_free(&line);

    ReadResult result;
    result.subtitles = std::move(subtitles);
    result.cancelled = input_format_context->pb->error;
    read_data_function = val::undefined();
    return result;
  }

  InitResult init(emscripten::val read_function) {
    read_data_function = read_function;

    reset_fragment();
    cut_on_length_until = SEEK_FRAGMENT_WINDOW;
    output.clear();
    subtitles.clear();
    video_mime_type.clear();
    audio_mime_type.clear();

    init_input();
    init_output();
    init_streams();
    prepare_output();

    IOInfo infoObj;
    infoObj.input.formatName  = input_format_context->iformat->name ? input_format_context->iformat->name : "";
    infoObj.input.mimeType    = input_format_context->iformat->mime_type ? input_format_context->iformat->mime_type : "";
    infoObj.input.duration    = duration_in_seconds();
    infoObj.input.video_mime_type = video_mime_type;
    infoObj.input.audio_mime_type = audio_mime_type;

    infoObj.output.formatName = output_format_context->oformat->name ? output_format_context->oformat->name : "";
    infoObj.output.mimeType   = output_format_context->oformat->mime_type ? output_format_context->oformat->mime_type : "";
    infoObj.output.duration   = 0.0;
    if (sound_alone) {
      infoObj.output.mimeType = audio_index < 0 ? "" : "audio/mp4";
      if (audio_index < 0) infoObj.output.formatName.clear();
    } else {
      infoObj.output.video_mime_type = video_mime_type;
    }
    infoObj.output.audio_mime_type = audio_mime_type;

    InitResult result;
    result.has_audio = audio_index >= 0;
    if (!song()) result.video_info = video_info();
    if (auto pos = av_dict_get(input_format_context->metadata, "attachments_pos", NULL, 0)) result.attachments_pos = strtod(pos->value, NULL);
    result.subtitles = std::move(subtitles);
    result.audio_streams = std::move(audio_streams);
    result.audio_stream_index = audio_index;
    result.info = infoObj;
    result.timestamp_offset = -OUTPUT_TS_OFFSET_SECONDS;

    for (int i = 0; i < input_format_context->nb_chapters; i++) {
      AVChapter *av_chapter = input_format_context->chapters[i];
      // dividing last keeps 194980000000 / 1e9 at 194.98, where av_q2d's 1e-9 gives 194.98000000000002
      Chapter chapter;
      chapter.index = i;
      chapter.start = (double)av_chapter->start * av_chapter->time_base.num / av_chapter->time_base.den;
      chapter.end = (double)av_chapter->end * av_chapter->time_base.num / av_chapter->time_base.den;
      AVDictionaryEntry *capter_entry = NULL;
      capter_entry = av_dict_get(av_chapter->metadata, "title", NULL, 0);
      if (capter_entry) {
        chapter.title = capter_entry->value;
      }
      result.chapters.push_back(chapter);
    }

    load_index(result);

    /*
     * A delayed moov means there is nothing to hand back yet, so one read is done here to produce it.
     *
     * Placed AFTER the index walk on purpose: that walk seeks the input back to zero, so the packets this
     * consumes are the ones the caller's first `read` would have taken anyway, rather than a set that
     * would then be muxed a second time.
     */
    if (header_pending) {
      auto fragment = read(read_function);
      if (fragment.cancelled) throw runtime_error("Cancelled");
      result.subtitles.insert(result.subtitles.end(), fragment.subtitles.begin(), fragment.subtitles.end());
      result.data = fragment.data;
    } else {
      result.data = output.take();
    }

    read_data_function = val::undefined();
    wrote = false;

    return result;
  }

  static void set_lookahead_duration(AVPacket* pkt, int64_t next_dts) {
    if (
      next_dts != AV_NOPTS_VALUE &&
      pkt->dts != AV_NOPTS_VALUE &&
      next_dts > pkt->dts &&
      (uint64_t)next_dts - (uint64_t)pkt->dts <= (uint64_t)INT_MAX
    ) {
      pkt->duration = next_dts - pkt->dts;
    }
  }

  static void clamp_monotonic_dts(AVPacket* pkt, int64_t& last_dts, uint32_t& total_clamps, const char* kind) {
    if (pkt->dts == AV_NOPTS_VALUE) return;
    if (last_dts != AV_NOPTS_VALUE && pkt->dts <= last_dts) {
      const int64_t original_dts = pkt->dts;
      // the mp4 muxer rejects non-monotonic dts, so force it forward and clamp pts up to match
      pkt->dts = last_dts + 1;
      if (pkt->pts != AV_NOPTS_VALUE && pkt->pts < pkt->dts) {
        pkt->pts = pkt->dts;
      }
      total_clamps++;
      if (total_clamps == 1) {
        printf("WARN: clamped non-monotonic %s DTS (%lld -> %lld)\n", kind, (long long)original_dts, (long long)pkt->dts);
      }
    }
    last_dts = pkt->dts;
  }

  // With the sound alone in the mp4, count actual output samples
  // (including encoder delay) so fragment timing still describes muxed data.
  void account_audio(AVPacket* pkt) {
    const auto base = output_format_context->streams[pkt->stream_index]->time_base;
    if (!frag_open) {
      frag_open = true;
      frag_pts = pkt->pts == AV_NOPTS_VALUE ? 0 : pkt->pts * av_q2d(base);
      frag_pos = pkt->pos < 0 ? audio_pos : pkt->pos;
      frag_seconds = 0;
    }
    frag_seconds += pkt->duration * av_q2d(base);
  }

  // playback beside software video keeps short fragments throughout, a caller that only listens needs them after a seek
  double sound_fragment_seconds() const {
    return software || frag_pts < cut_on_length_until ? FRAGMENT_SECONDS : SOUND_FRAGMENT_SECONDS;
  }

  void flush_pending_audio(int64_t next_dts) {
    if (!pending_audio) return;
    Packet pending = std::move(pending_audio);
    set_lookahead_duration(pending.get(), next_dts);
    if (sound_alone) account_audio(pending.get());
    if (int ret = write_packet(pending.get()); ret < 0)
      printf("ERROR: could not write interleaved frame | %s \n", av_err2str(ret));
  }

  // copied sound goes out once the time of the next packet says how long it lasts
  void copy_audio(Packet pkt) {
    clamp_monotonic_dts(pkt.get(), last_audio_dts, total_clamped_audio_dts, "audio");
    flush_pending_audio(pkt->dts);
    pending_audio = std::move(pkt);
  }

  bool copies_aac() const {
    return !needs_audio_transcoding && header_aac.writable()
      && input_format_context->streams[audio_index]->codecpar->codec_id == AV_CODEC_ID_AAC;
  }

  // A transport stream says in every frame how its AAC is made, other containers once for the track and where that changes.
  bool aac_changes(const AVPacket* pkt) const {
    if (!copies_aac()) return false;
    const auto* par = input_format_context->streams[audio_index]->codecpar;
    size_t size = 0;
    const uint8_t* extradata = av_packet_get_side_data(pkt, AV_PKT_DATA_NEW_EXTRADATA, &size);
    const AacConfig config = audio_bsf ? AacConfig::adts(pkt->data, pkt->size)
      : extradata ? AacConfig(extradata, size) : AacConfig(par->extradata, par->extradata_size);
    return config.rate && config != header_aac;
  }

  // From this packet on, up to the next seek. A browser's decoder refuses sound that is not what the init segment says.
  void convert_copied_audio(const AVPacket* pkt, AVStream* out_stream) {
    needs_audio_transcoding = true;
    prepare_audio_transcoder();
    if (audio_end == INFINITY) return; // nothing was copied yet
    const double start = max(audio_end, audio_time(pkt));
    flush_pending_audio(llround(start / av_q2d(out_stream->time_base)));
    next_audio_pts = llround(start * audio_avcc->sample_rate);
    audio_pts_initialized = after_copied_audio = true;
  }

  /** Silence in the form of the copied sound. Empty where this module can write none: FLAC, AC-3 and E-AC-3. */
  struct Silence { string_view frame; double seconds = 0; };
  Silence copied_silence() const {
    const auto* par = input_format_context->streams[audio_index]->codecpar;
    if (copies_aac()) return { AAC_CHANNELS[header_aac.channels - 1].silence, 1024.0 / header_aac.rate };
    if (par->codec_id == AV_CODEC_ID_OPUS && par->ch_layout.nb_channels <= 2) return { SILENT_OPUS, 0.02 };
    return {};
  }

  int write_silence(double seconds, AVStream* out_stream) {
    if (audio_end == INFINITY) audio_end = heard_from;
    if (needs_audio_transcoding) {
      if (!audio_pts_initialized) next_audio_pts = llround(audio_end * audio_avcc->sample_rate);
      audio_pts_initialized = true;
      for (int64_t left = llround(seconds * audio_avcc->sample_rate); left > 0; left -= aac_frame_size) {
        const int samples = min<int64_t>(left, aac_frame_size);
        if (av_frame_make_writable(audio_output_frame) < 0) return -1;
        av_samples_set_silence(audio_output_frame->data, 0, samples, audio_avcc->ch_layout.nb_channels, audio_avcc->sample_fmt);
        if (av_audio_fifo_write(audio_fifo, (void**)audio_output_frame->data, samples) < samples
            || encode_fifo(out_stream, aac_frame_size) < 0) return -1;
      }
      audio_end = encoded_seconds();
      return 0;
    }
    const Silence silence = copied_silence();
    const int count = lround(seconds / silence.seconds);
    for (int i = 0; i < count; i++) {
      AVPacket* pkt = av_packet_alloc();
      if (!pkt || av_new_packet(pkt, silence.frame.size()) < 0) {
        av_packet_free(&pkt);
        return -1;
      }
      memcpy(pkt->data, silence.frame.data(), silence.frame.size());
      pkt->stream_index = out_stream->index;
      pkt->flags = AV_PKT_FLAG_KEY;
      pkt->pts = pkt->dts = llround((audio_end + seconds * i / count) / av_q2d(out_stream->time_base));
      copy_audio(Packet(pkt));
    }
    audio_end += count * silence.seconds;
    return 0;
  }

  double audio_time(const AVPacket* pkt) const {
    return pkt->pts == AV_NOPTS_VALUE ? NAN : pkt->pts * av_q2d(input_format_context->streams[audio_index]->time_base);
  }

  // Matroska rounds to milliseconds, which would add up to a hole within seconds.
  double audio_length(const AVPacket* pkt) const {
    if (copies_aac()) return copied_silence().seconds;
    const auto* stream = input_format_context->streams[audio_index];
    const double seconds = pkt->duration * av_q2d(stream->time_base);
    // Matroska says 2 ms of a packet of 2.5, MP4 counts the sound that is missing after it as well, and NUT says nothing
    if (stream->codecpar->codec_id != AV_CODEC_ID_OPUS || pkt->size < 2) return seconds;
    const int mode = pkt->data[0] >> 3, code = pkt->data[0] & 3;
    const double frame = mode >= 16 ? 2.5 * (1 << mode % 4) : mode >= 12 ? 10 << mode % 2 : mode % 4 == 3 ? 60 : 10 << mode % 4;
    return frame / 1000 * (code == 0 ? 1 : code < 3 ? 2 : pkt->data[1] & 63);
  }

  /** The seconds of silence that belong in front of the first packet that waits, or 0: the least that any of them is late. */
  double hole_in_audio() const {
    // AVI stores no times. FFmpeg works them out, wrongly for old films that state a constant rate for an MP3 without one.
    if (!strcmp(input_format_context->iformat->name, "avi")) return 0;
    if (!needs_audio_transcoding && copied_silence().frame.empty()) return 0;
    double hole = INFINITY, end = audio_end == INFINITY ? heard_from : audio_end;
    for (const auto& pkt : waiting_audio) {
      hole = min(hole, audio_time(pkt.get()) - end);
      if (hole <= SHORTEST_HOLE) return 0;
      end += audio_length(pkt.get());
    }
    const bool wma = !strncmp(avcodec_get_name(input_format_context->streams[audio_index]->codecpar->codec_id), "wma", 3);
    return hole > (wma ? SHORTEST_WMA_HOLE : SHORTEST_HOLE) && (hole < LONGEST_HOLE || is_join(hole)) ? hole : 0;
  }

  /** The pictures may go on without sound for as long before the gap. Behind it the sound has to come in the first piece. */
  bool is_join(double hole) const {
    const double end = audio_end == INFINITY ? heard_from : audio_end, back = end + hole;
    return min(back, unseen_until) - max(end, unseen_from) > JOIN && unseen_from - end < JOIN && back - unseen_until < FRAGMENT_SECONDS;
  }

  /**
   * RealMedia says when its sound was heard, and the clock of the sound was often another one: what is called 8000 Hz came at 8018, which
   * makes it 2.5 s too long after 18 minutes. What it was off throughout 10 s, the resampler makes up for in the next 10.
   */
  void keep_in_time(const AVPacket* pkt) {
    if (!is_realmedia() || audio_end == INFINITY) return;
    const double late = audio_end - audio_time(pkt);
    lateness = { min(lateness.least, late), max(lateness.most, late), lateness.seconds + audio_length(pkt) };
    if (lateness.seconds < 10) return;
    const double off = clamp(0.0, lateness.least, lateness.most);
    lateness = {};
    if (abs(off) > 0.02) swr_set_compensation(audio_resampler, -lround(off * audio_avcc->sample_rate), 10 * audio_avcc->sample_rate);
  }

  void write_audio(bool at_end = false) {
    while (!waiting_audio.empty()) {
      AVStream* out_stream = output_format_context->streams[streams_list[audio_index]];
      if (const double hole = hole_in_audio(); hole && !(at_end && waiting_audio.size() == 1)) {
        if (is_join(hole)) {
          (audio_end == INFINITY ? heard_from : audio_end) += hole;
          if (audio_pts_initialized) next_audio_pts += llround(hole * audio_avcc->sample_rate);
          continue;
        }
        const double waited = audio_time(waiting_audio.back().get()) - audio_time(waiting_audio.front().get());
        if (waited < HOLE_PROOF && !at_end) return;
        // the worker answers nothing while it encodes, so a long hole is filled a second at a time, with each packet after it
        const double part = needs_audio_transcoding && hole > 2 && !at_end ? 1 : hole;
        if (write_silence(part, out_stream) < 0) printf("ERROR: could not write silence\n");
        else if (part < hole) return;
      }
      Packet current = std::move(waiting_audio.front());
      waiting_audio.pop_front();
      AVPacket* pkt = current.get();
      if (pkt->pos >= 0) audio_pos = pkt->pos;
      if (aac_changes(pkt)) convert_copied_audio(pkt, out_stream);
      if (needs_audio_transcoding) {
        keep_in_time(pkt);
        if (transcode_audio(pkt, out_stream) < 0) printf("ERROR: could not transcode audio\n");
        if (audio_pts_initialized) audio_end = encoded_seconds();
      } else if (!filter_audio_packet(pkt)) {
        printf("ERROR: could not filter audio packet\n");
      } else {
        audio_end = (audio_end == INFINITY ? audio_time(pkt) : audio_end) + audio_length(pkt);
        av_packet_rescale_ts(pkt, input_format_context->streams[audio_index]->time_base, out_stream->time_base);
        copy_audio(std::move(current));
      }
    }
  }

  static int64_t estimate_video_dts_step(const QueuedVideo& item) {
    if (item.packet && item.packet->duration > 0) return item.packet->duration;
    if (item.avg_frame_rate.num > 0 && item.avg_frame_rate.den > 0 && item.out_time_base.den > 0) {
      const int64_t step = av_rescale_q(1, av_inv_q(item.avg_frame_rate), item.out_time_base);
      if (step > 0) return step;
    }
    if (item.r_frame_rate.num > 0 && item.r_frame_rate.den > 0 && item.out_time_base.den > 0) {
      const int64_t step = av_rescale_q(1, av_inv_q(item.r_frame_rate), item.out_time_base);
      if (step > 0) return step;
    }
    return 1;
  }

  void resolve_unset_video_dts(int64_t anchor_dts) {
    if (unset_video_dts.empty()) return;
    if (anchor_dts == AV_NOPTS_VALUE) {
      int64_t min_pts = AV_NOPTS_VALUE;
      for (const auto& item : unset_video_dts) {
        if (item.packet->pts != AV_NOPTS_VALUE && (min_pts == AV_NOPTS_VALUE || item.packet->pts < min_pts)) {
          min_pts = item.packet->pts;
        }
      }
      if (min_pts != AV_NOPTS_VALUE) {
        anchor_dts = min_pts + estimate_video_dts_step(unset_video_dts.back());
      } else {
        int64_t cursor = last_video_dts != AV_NOPTS_VALUE ? last_video_dts + 1 : 0;
        for (auto& item : unset_video_dts) {
          item.packet->dts = cursor;
          cursor += estimate_video_dts_step(item);
          queue_video(item);
        }
        unset_video_dts.clear();
        return;
      }
    }

    int64_t next_dts = anchor_dts;
    for (size_t i = unset_video_dts.size(); i-- > 0;) {
      auto& item = unset_video_dts[i];
      int64_t dts = next_dts - estimate_video_dts_step(item);
      if (item.packet->pts != AV_NOPTS_VALUE && dts > item.packet->pts) {
        dts = item.packet->pts;
      }
      item.packet->dts = dts;
      next_dts = dts;
    }
    for (auto& item : unset_video_dts) {
      queue_video(item);
    }
    unset_video_dts.clear();
  }

  /** The demuxer marks them where the film has an index, and leaves a time before 0 where it comes in fragments. */
  static bool is_unseen(const QueuedVideo& item) {
    return item.packet->flags & AV_PKT_FLAG_DISCARD || (item.packet->pts < 0 && item.packet->pts != AV_NOPTS_VALUE);
  }

  /**
   * A film can store pictures behind a keyframe that are shown before it, and most of them need ones from before the keyframe. At the start
   * and after a jump those are missing. Some browsers pass over such pictures, but on a Mac all fail at those of H.264, and Firefox at HEVC.
   */
  bool is_undecodable(const QueuedVideo& item) const {
    return item.packet->pts != AV_NOPTS_VALUE && item.packet->pts < first_keyframe && (heard_from > 0 || is_unseen(item));
  }

  static int64_t ticks(int64_t microseconds, AVRational time_base) {
    return av_rescale_q_rnd(microseconds, AV_TIME_BASE_Q, time_base, AV_ROUND_UP);
  }

  /** Whether the picture waits, here or behind others that did. */
  bool hold_cut_video(const QueuedVideo& item) {
    AVPacket* pkt = item.packet;
    if (pkt->flags & AV_PKT_FLAG_KEY && !cut_video.empty()) {
      place_cut_video();
      // What is left needs to be there only for pictures that are stored after the keyframe and shown before it. An unseen one has none
      // of those that is seen, and what is shown after a seen one belongs to the end of the cut before.
      if (is_unseen(item) || (!cut_video.empty() && cut_video.front().packet->pts >= pkt->pts)) drop_cut_video();
    }
    // the first of a run waits as well, since what belongs before it can be stored after it
    const bool begins = last_video_dts == AV_NOPTS_VALUE && ready_video.empty() && pkt->pts != AV_NOPTS_VALUE;
    if (cut_video.empty() && !is_unseen(item) && !begins) {
      if (ready_video.empty()) return false;
      ready_video.push_back(item);
      return true;
    }
    if (pkt->pts == AV_NOPTS_VALUE) pkt->pts = pkt->dts;
    cut_video.push_back(item);
    cut_video_bytes += pkt->size;
    if (!is_unseen(item)) first_seen = min(first_seen, pkt->pts);
    // none is shown before the time it is decoded at, so what comes later belongs behind these
    if (first_seen != INT64_MAX && pkt->dts - first_seen > ticks(INSTANT * cut_video.size() + APART, item.out_time_base)) place_cut_video();
    if (cut_video_bytes > MAX_CUT_VIDEO_BYTES) release_cut_video(cut_video.end());
    return true;
  }

  void queue_video(const QueuedVideo& item) {
    if (!hold_cut_video(item)) ready_video.push_back(item);
  }

  /** Gives the unseen pictures their instants before the first that is seen. Those behind the last that is seen wait on. */
  void place_cut_video() {
    if (first_seen == INT64_MAX) return;
    const AVRational base = cut_video.front().out_time_base;
    const int64_t step = ticks(INSTANT, base);
    const auto seen = find_if_not(cut_video.begin(), cut_video.end(), is_unseen);
    const int64_t decoded_at = min(first_seen, seen->packet->dts);
    for (auto it = cut_video.begin(); it != seen; ++it) it->packet->dts = decoded_at - (seen - it) * step;

    // a keyframe can follow right on pictures that are stored behind the first that is seen and shown before it
    const auto waits_on = [&](const QueuedVideo& item) { return is_unseen(item) && item.packet->pts >= first_seen; };
    const auto end = find_if_not(cut_video.rbegin(), cut_video.rend(), waits_on).base();
    std::vector<QueuedVideo> shown(cut_video.begin(), end);
    sort(shown.begin(), shown.end(), [](const QueuedVideo& a, const QueuedVideo& b) { return a.packet->pts < b.packet->pts; });
    const auto first = stable_partition(shown.begin(), shown.end(), is_unseen);
    int64_t next = first_seen;
    for (auto it = shown.begin(); it != shown.end(); ++it) {
      if (it == first && it != shown.begin()) {
        next = max(next, first_seen + ticks(APART, base));
        seen_from = next * av_q2d(base);
      }
      it->packet->pts = it < first ? next : max(it->packet->pts, next);
      next = it->packet->pts + step;
    }
    release_cut_video(end);
  }

  void release_cut_video(std::deque<QueuedVideo>::iterator end) {
    ready_video.insert(ready_video.end(), cut_video.begin(), end);
    cut_video.erase(cut_video.begin(), end);
    cut_video_bytes = 0;
    for (const auto& item : cut_video) cut_video_bytes += item.packet->size;
    first_seen = INT64_MAX;
  }

  void drop_cut_video() {
    for (auto& item : cut_video) av_packet_free(&item.packet);
    cut_video.clear();
    release_cut_video(cut_video.end());
  }

  /** A film in which no picture is seen plays as it is. */
  void end_cut_video() {
    place_cut_video();
    if (last_video_dts == AV_NOPTS_VALUE && ready_video.empty()) release_cut_video(cut_video.end());
    drop_cut_video();
  }

  void flush_pending_video(int64_t next_dts, double next_pts = NAN) {
    if (!pending_video.packet) return;
    set_lookahead_duration(pending_video.packet, next_dts);
    const double saved_pts = pending_video.pts;
    const int64_t saved_pos = pending_video.pos;
    const double saved_seconds = pending_video.seconds;
    const AVRational saved_time_base = pending_video.time_base;
    const int64_t pkt_duration = pending_video.packet->duration;
    const int64_t pkt_pts = pending_video.packet->pts;
    int ret = write_packet(pending_video.packet);
    pending_video.reset();
    if (ret < 0) {
      // An isolated bad input packet need not discard the next picture.
      printf("Error writing frame: %s\n", ffmpegErrStr(ret).c_str());
      return;
    }
    if (!frag_open) {
      frag_open = true;
      frag_pts = saved_pts;
      frag_pos = saved_pos;
      frag_seconds = 0;
      frag_unseen = 0;
      frag_max_pts = AV_NOPTS_VALUE;
    }
    const double step_seconds =
      pkt_duration > 0 && saved_time_base.den > 0
        ? pkt_duration * av_q2d(saved_time_base)
        : saved_seconds;
    frag_seconds += step_seconds;
    if (step_seconds - abs(next_pts - saved_pts) > JOIN) frag_unseen += step_seconds;
    if (pkt_pts != AV_NOPTS_VALUE && (frag_max_pts == AV_NOPTS_VALUE || pkt_pts > frag_max_pts)) {
      frag_max_pts = pkt_pts;
    }
  }

  void check_output(int status) {
    if (status >= 0) return;
    // A failed fragment is unusable until seek() rebuilds the muxer.
    output_avio_context->error = status;
    output.clear();
    read_data_function = val::undefined();
    throw runtime_error("Could not write MP4 fragment: " + ffmpegErrStr(status));
  }

  int write_packet(AVPacket* pkt) {
    const int ret = av_interleaved_write_frame(output_format_context, pkt);
    // The interleaver may run out of memory before the muxer or AVIO sees the packet.
    if (ret == AVERROR(ENOMEM)) check_output(ret);
    check_output(output_avio_context->error);
    return ret;
  }

  bool flush_fragment(bool allow_header_only) {
    check_output(av_interleaved_write_frame(output_format_context, nullptr));
    check_output(av_write_frame(output_format_context, nullptr));
    // With delay_moov the first flush writes only the header. The second
    // writes the media. Audio-only init leaves that media for the next read.
    if (header_pending) {
      if (allow_header_only) return false;
      check_output(av_write_frame(output_format_context, nullptr));
    }
    return true;
  }

  ReadResult read(emscripten::val read_function) {
    if (output_avio_context) check_output(output_avio_context->error);
    read_data_function = read_function;
    forget_failed_read();

    output.clear();
    subtitles.clear();
    frag_closed = false;

    bool finished = false;
    bool backpressure = false;
    const uint32_t clamped_audio_dts = total_clamped_audio_dts;
    const uint32_t clamped_video_dts = total_clamped_video_dts;

    while (true) {
      if (output_finalized) { finished = true; break; }
      // Beside a full queue of pictures the rest of a second of sound only comes once some of them are taken
      if (sound_alone && frag_open && frag_seconds >= (backpressure ? min(FRAGMENT_SECONDS, queued_seconds() / 5) : sound_fragment_seconds())) {
        if (!flush_fragment(true)) break;
        frag_open = false;
        wrote = false;
        break;
      }
      QueuedVideo video_item;
      bool have_ready_video = false;
      if (!ready_video.empty()) {
        video_item = ready_video.front();
        ready_video.pop_front();
        have_ready_video = true;
      }

      if (!have_ready_video) {
        int ret;
        if (software) {
          ret = next_packet(false, packet);
          if (ret == AVERROR(ENOBUFS)) {
            if (exchange(backpressure, true)) break;
            continue;
          }
        } else {
          packet = av_packet_alloc();
          ret = read_packet(packet);
        }
        if (ret < 0) {
          av_packet_free(&packet);
          if (ret == AVERROR_EXIT) {
            ReadResult cancelled_result;
            cancelled_result.cancelled = true;
            read_data_function = val::undefined();
            return cancelled_result;
          }
          if (ret == AVERROR_EOF) {
            if (!unset_video_dts.empty()) {
              resolve_unset_video_dts(AV_NOPTS_VALUE);
              continue;
            }
            if (!cut_video.empty()) {
              end_cut_video();
              continue;
            }
            // Once, and only once. av_write_trailer frees and NULLs s->priv_data on its way out
            // (lavf mux.c), so a second call reaches movenc with a null MOVMuxContext and dereferences
            // it. Under emcc without SAFE_HEAP that reads as zeros rather than trapping, which clears
            // FF_MOV_FLAG_FRAGMENT and sends the muxer down the non-fragmented branch, emitting a
            // degenerate moov into the output as if it were a media segment. Reachable because seek()
            // ends by calling read(), so a seek that lands at the end finalizes the muxer, and a read
            // that follows finalizes it again.
            if (!output_finalized && (!software || audio_index >= 0)) {
              write_audio(true);
              if (needs_audio_transcoding) {
                auto* stream = output_format_context->streams[streams_list[audio_index]];
                // a file that was cut ends with an error of its decoder
                transcode_audio(nullptr, stream);
                if ((audio_resampler && encode_audio(nullptr, stream) < 0) ||
                    send_audio_frame_to_encoder(nullptr, stream) < 0) {
                  if (sound_alone) throw runtime_error("AAC drain failed");
                  printf("ERROR: could not finish the sound\n");
                }
              }
              flush_pending_audio(AV_NOPTS_VALUE);
              flush_pending_video(AV_NOPTS_VALUE);
              avio_flush(output_format_context->pb);
              output_finalized = true;
              const int trailer = av_write_trailer(output_format_context);
              frag_open = false;
              check_output(trailer);
            }
            finished = true;
            break;
          }
          if (software) throw runtime_error(ffmpegErrStr(ret));
          break;
        }

        AVStream* in_stream  = input_format_context->streams[packet->stream_index];
        note_picture(packet);
        to_content_time(packet);

        if (in_stream->codecpar->codec_type == AVMEDIA_TYPE_SUBTITLE) {
          collect_lines(packet);
          av_packet_free(&packet);
          continue;
        }

        if (packet->stream_index >= number_of_streams
            || streams_list[packet->stream_index] < 0) {
          av_packet_free(&packet);
          continue;
        }

        AVStream* out_stream = output_format_context->streams[streams_list[packet->stream_index]];

        // The map is not only for deciding what to keep, it has to be applied to the packet: the muxer reads
        // stream_index off the packet and rejects anything past the end of ITS stream list. This was silent
        // for as long as the two numberings happened to agree, which they do whenever video comes first and
        // only trailing streams are dropped. Hand it a file whose four audio tracks precede the video and
        // every video packet is refused as "Invalid packet stream index: 4", for an mp4 with no video in it.
        packet->stream_index = streams_list[packet->stream_index];

        if (in_stream->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) {
          // the second of sound before another cut, for a decoder to get going. One that runs here leaves it out by itself
          if (packet->flags & AV_PKT_FLAG_DISCARD && !needs_audio_transcoding && audio_end != INFINITY && audio_time(packet) < audio_end) {
            av_packet_free(&packet);
            continue;
          }
          waiting_audio.emplace_back(packet);
          packet = nullptr;
          write_audio();
          continue;
        }

        // taken before the rescale, which reinterprets both fields in the output's time base
        const double packet_seconds = packet->duration * av_q2d(in_stream->time_base);
        const int64_t packet_pos = packet->pos;
        av_packet_rescale_ts(packet, in_stream->time_base, out_stream->time_base);

        video_item = {
          packet,
          packet_seconds,
          packet_pos,
          out_stream->time_base,
          in_stream->avg_frame_rate,
          in_stream->r_frame_rate,
        };
        packet = nullptr;

        if (first_keyframe == AV_NOPTS_VALUE && video_item.packet->flags & AV_PKT_FLAG_KEY) first_keyframe = video_item.packet->pts;
        if (is_undecodable(video_item)) {
          av_packet_free(&video_item.packet);
          continue;
        }

        if (video_item.packet->dts == AV_NOPTS_VALUE) {
          unset_video_dts.push_back(video_item);
          if (unset_video_dts.size() >= MAX_UNSET_VIDEO_DTS) {
            resolve_unset_video_dts(AV_NOPTS_VALUE);
          }
          continue;
        }
        if (!unset_video_dts.empty()) {
          resolve_unset_video_dts(video_item.packet->dts);
          queue_video(video_item);
          continue;
        }
        if (hold_cut_video(video_item)) continue;
      }

      Packet incoming(video_item.packet);
      AVPacket* vpkt = incoming.get();
      const double packet_seconds = video_item.seconds;
      const int64_t packet_pos = video_item.pos;
      const AVRational out_time_base = video_item.out_time_base;
      bool is_keyframe = vpkt->flags & AV_PKT_FLAG_KEY;

      clamp_monotonic_dts(vpkt, last_video_dts, total_clamped_video_dts, "video");

      if (vpkt->pts == AV_NOPTS_VALUE && vpkt->dts != AV_NOPTS_VALUE) {
        vpkt->pts = vpkt->dts;
      }

      /*
       * Where one fragment ends and the next begins, decided here rather than by the muxer.
       *
       * A fragment is closed BEFORE the packet that starts the next one is written, which is what
       * lets the closed fragment be reported while the packet in hand belongs to its successor. That
       * ordering is why the keyframe case works at all: a fragment has to START at a keyframe to be
       * decodable on its own, so the keyframe cannot be the packet that ends one.
       *
       * Two reasons to close. A keyframe, which is what frag_keyframe did and what playback wants,
       * and length, which is shorter after a seek or the start. See SEEK_FRAGMENT_WINDOW.
       */
      const double packet_pts_seconds = vpkt->pts * av_q2d(out_time_base);
      flush_pending_video(vpkt->dts, packet_pts_seconds);

      const double longest =
        packet_pts_seconds < cut_on_length_until ? FRAGMENT_SECONDS : LONGEST_FRAGMENT_SECONDS;
      /*
       * A length cut cannot split a B-frame reorder group: if the next fragment opens with a frame
       * presented before one the previous fragment already closed over, their presentation ranges
       * overlap and Firefox MSE evicts the earlier frame, leaving its slot showing a neighbour.
       * Waiting for a packet whose pts passes every pts already in the open fragment finishes the
       * reorder group first, holding one video packet gives the last packet of a fragment its exact
       * dts duration instead of the container's truncated packet->duration, and draining the
       * interleave queue before flushing keeps trailing frames out of the next fragment when audio
       * lags video.
       *
       * FFmpeg takes the times at which the pictures of a Matroska film are stored from the ones before. So
       * behind a stretch without a picture the first or the second one is stored for as long as it, and that
       * does not count: cut right there, the fragment lacks the sound that comes back with the pictures, and
       * the last picture in it is said to last into what follows.
       */
      const bool past_reorder =
        frag_max_pts == AV_NOPTS_VALUE ||
        (vpkt->pts != AV_NOPTS_VALUE && vpkt->pts > frag_max_pts);
      const bool close_now =
        frag_open && frag_seconds > 0 &&
        (is_keyframe || (frag_seconds - frag_unseen >= longest && past_reorder));

      if (close_now) {
        closed_pts = frag_pts;
        closed_pos = frag_pos;
        closed_seconds = frag_seconds;
        frag_closed = true;
        flush_fragment(false);
        frag_open = false;
        frag_max_pts = AV_NOPTS_VALUE;
      }

      pending_video = { incoming.release(), max(packet_pts_seconds, seen_from), packet_pos, packet_seconds, out_time_base };
      if (wrote) {
        wrote = false;
        break;
      }
    }

    ReadResult result;
    result.subtitles = std::move(subtitles);
    result.data = output.take();
    // the fragment this call closed, or at EOF the one the trailer flushed
    result.offset = frag_closed ? closed_pos : frag_pos;
    result.pts = frag_closed ? closed_pts : frag_pts;
    result.duration = frag_closed ? closed_seconds : frag_seconds;
    frag_closed = false;
    result.cancelled = false;
    result.finished = finished;
    result.backpressure = backpressure;
    result.generation = generation;
    result.clamped_audio_dts = total_clamped_audio_dts - clamped_audio_dts;
    result.clamped_video_dts = total_clamped_video_dts - clamped_video_dts;

    read_data_function = val::undefined();
    return result;
  }

  ReadResult seek(emscripten::val read_function, double timestamp) {
    read_data_function = read_function;

    /*
     * The input is NOT reopened. `av_seek_frame` below is what repositions a demuxer, and it needs a live
     * context to do it on.
     *
     * Closing and reopening re-read and re-parsed the container header on every seek, and for matroska
     * that means the cues, which sit at the tail of the file: a measured 583 KB read from the far end of
     * a 1.2 GB file, every time, for an index the still-open context already held. Dropping it took a
     * seek on a passthrough file from 14.2 ms to 10.0 ms, with byte identical output.
     */
    if (software) {
      ++generation;
      reset_video();
      seek_ms = timestamp * 1000;
      input_format_context->pb->error = 0;
    }
    destroy_output();
    // init_streams/prepare_decoder/prepare_audio_encoder below all rebuild these over the live pointers,
    // so without this every seek of a transcoded-audio file leaked two codec contexts and its PCM buffers
    destroy_audio();

    av_packet_free(&packet);

    reset_fragment();
    heard_from = timestamp - 0.05;
    output.clear();
    subtitles.clear();

    needs_audio_transcoding = false;

    init_output();
    init_streams(true);
    prepare_output(true);
    // At 8 kHz one AAC frame spans 128 ms. Starting the encoder just 50 ms
    // before a jump can soften the first 10 ms of an onset at the target.
    if (song() && audio_avcc && heard_from > 0)
      heard_from = min(heard_from, max(0.0, timestamp - double(aac_frame_size) / audio_avcc->sample_rate));
    subtitles.clear();
    wrote = false;

    // destroy_audio above freed the resampler and the fifo, and prepare_audio_encoder built new ones, so
    // there is no carried-over audio left to drain; only the clock has to be seeded again from the first
    // packet at the new position
    audio_pts_initialized = false;

    // the seconds-to-time_base conversion was previously a bare millisecond value, correct only for matroska
    AVStream* stream = input_format_context->streams[song() ? audio_index : video_stream_index];
    // same content-clock to input-clock conversion as seek_to_keyframe; see the note there. In an AVI a unit is as long as a picture, so down
    // to the one that is on
    int64_t seek_target = offset_in(stream->time_base) + av_rescale_q_rnd(
      timestamp * AV_TIME_BASE + 1,
      AV_TIME_BASE_Q,
      stream->time_base,
      AV_ROUND_DOWN
    );

    forget_failed_read();
    int ret = song() ? seek_sound(timestamp)
      : timestamp <= 0 ? seek_to_start()
      : seek_to_picture(seek_target);
    if (input_format_context->pb->error) ret = input_format_context->pb->error;
    if (ret < 0) {
      printf("ERROR: av_seek_frame: %s\n", ffmpegErrStr(ret).c_str());
      ReadResult cancelled_result;
      cancelled_result.cancelled = true;
      read_data_function = val::undefined();
      return cancelled_result;
    }

    // fragments are cut on length only while the caller is still assembling this seek
    cut_on_length_until = timestamp + SEEK_FRAGMENT_WINDOW;

    if (software && audio_index < 0) {
      ReadResult result;
      result.data = output.take();
      result.generation = generation;
      read_data_function = val::undefined();
      return result;
    }
    ReadResult read_result = read(read_function);
    return read_result;
  }

  // the order matters: audio_buffer's channel count is read back off audio_avcc, so that goes last
  void destroy_audio() {
    encoded_packet.reset();
    destroy_audio_bsf();
    if (audio_input_frame) {
      av_frame_free(&audio_input_frame);
      audio_input_frame = nullptr;
    }
    if (audio_output_frame) {
      av_frame_free(&audio_output_frame);
      audio_output_frame = nullptr;
    }
    if (audio_resampler) {
      swr_free(&audio_resampler);
      audio_resampler = nullptr;
    }
    av_channel_layout_uninit(&resampler_in_layout);
    resampler_in_format = AV_SAMPLE_FMT_NONE;
    resampler_in_rate = 0;
    if (audio_fifo) {
      av_audio_fifo_free(audio_fifo);
      audio_fifo = nullptr;
    }
    if (audio_decoder_avcc) {
      avcodec_free_context(&audio_decoder_avcc);
      audio_decoder_avcc = nullptr;
    }
    if (audio_avcc) {
      avcodec_free_context(&audio_avcc);
      audio_avcc = nullptr;
    }
  }

  void destroy() {
    av_packet_free(&packet);
    av_frame_free(&video_frame);
    av_frame_free(&earlier_frame);
    destroy_streams();
    destroy_text_subtitle_decoders();
    destroy_input();
    destroy_output();
    destroy_audio();

    if (video_decoder_avcc) {
      avcodec_free_context(&video_decoder_avcc);
      video_decoder_avcc = nullptr;
    }
    if (thumbnail_sws) {
      sws_freeContext(thumbnail_sws);
      thumbnail_sws = nullptr;
    }
    sws_freeContext(layout_context);
    layout_context = nullptr;
  }

private:
  static int avio_read(void* opaque, uint8_t* buf, int buf_size) {
    Remuxer* self = reinterpret_cast<Remuxer*>(opaque);

    const int64_t offset = self->input_format_context->pb->pos;
    if (offset >= self->input_length) return AVERROR_EOF;
    val result = self->read_data_function((double)offset, buf_size).await();
    if (result["rejected"].as<bool>()) return AVERROR_EXIT;

    // Set through a view: as<std::string>() has embind copy the bytes one by one in JavaScript.
    val bytes = result["resolved"];
    int const size = bytes["length"].as<int>();
    if (size == 0) return AVERROR_EOF;
    val(typed_memory_view(buf_size, buf)).call<void>("set", bytes);
    return size;
  }

  // avio keeps the position itself and asks only for the length
  static int64_t avio_seek(void* opaque, int64_t offset, int whence) {
    return whence == AVSEEK_SIZE ? reinterpret_cast<Remuxer*>(opaque)->input_length : offset;
  }

  /*
   * movenc marks every write of ftyp+moov with AVIO_DATA_MARKER_HEADER (both non-delayed write_header
   * and delayed mov_flush_fragment), and switches to SYNC_POINT / BOUNDARY_POINT / TRAILER before
   * emitting moof+mdat or mfra. Classifying by marker handles delayed headers spanning any number of
   * writes without setting wrote early on init().
   */
  static int avio_write_data_type(
    void* opaque,
    const uint8_t* buf,
    int buf_size,
    AVIODataMarkerType type,
    int64_t /*time*/
  ) {
    Remuxer* self = reinterpret_cast<Remuxer*>(opaque);
    if (buf_size <= 0) return buf_size;
    if (type == AVIO_DATA_MARKER_HEADER) {
      self->header_bytes += buf_size;
    } else {
      self->header_pending = false;
      self->wrote = true;
    }
    const auto* io = self->output_avio_context;
    const bool before_payload = io->direct && buf == io->buffer;
    // Reserve the index alongside the last fragment to avoid copying its media again.
    int64_t trailer = 0;
    if (before_payload && self->output_finalized && self->output_format_context->priv_data)
      av_opt_get_int(self->output_format_context->priv_data, "mfra_size", 0, &trailer);
    return self->output.append(buf, buf_size, before_payload, trailer);
  }
};

EMSCRIPTEN_BINDINGS(libav_wasm_simplified) {
  emscripten::register_vector<SubtitleFragment>("VectorSubtitleFragment");
  emscripten::register_vector<AudioStream>("VectorAudioStream");
  emscripten::register_vector<Chapter>("VectorChapter");

  emscripten::value_object<SubtitleFragment>("SubtitleFragment")
    .field("streamIndex", &SubtitleFragment::streamIndex)
    .field("isHeader",    &SubtitleFragment::isHeader)
    .field("data",        &SubtitleFragment::data)
    .field("codec",       &SubtitleFragment::codec)
    .field("bytes",       &SubtitleFragment::bytes)
    .field("language",    &SubtitleFragment::language)
    .field("title",       &SubtitleFragment::title)
    .field("disposition", &SubtitleFragment::disposition)
    .field("start",       &SubtitleFragment::start)
    .field("end",         &SubtitleFragment::end);

  emscripten::value_object<AudioStream>("AudioStream")
    .field("streamIndex", &AudioStream::streamIndex)
    .field("language",    &AudioStream::language)
    .field("title",       &AudioStream::title)
    .field("disposition", &AudioStream::disposition);

  emscripten::value_object<Chapter>("Chapter")
    .field("index",  &Chapter::index)
    .field("start",  &Chapter::start)
    .field("end",    &Chapter::end)
    .field("title",  &Chapter::title);

  emscripten::value_object<MediaInfo>("MediaInfo")
    .field("formatName",      &MediaInfo::formatName)
    .field("mimeType",        &MediaInfo::mimeType)
    .field("duration",        &MediaInfo::duration)
    .field("videoMimeType",   &MediaInfo::video_mime_type)
    .field("audioMimeType",   &MediaInfo::audio_mime_type);

  emscripten::value_object<IOInfo>("IOInfo")
    .field("input",  &IOInfo::input)
    .field("output", &IOInfo::output);

  emscripten::value_object<InitResult>("InitResult")
    .field("videoInfo", &InitResult::video_info)
    .field("hasAudio", &InitResult::has_audio)
    .field("data",        &InitResult::data)
    .field("attachmentsPos", &InitResult::attachments_pos)
    .field("subtitles",   &InitResult::subtitles)
    .field("audioStreams", &InitResult::audio_streams)
    .field("audioStreamIndex", &InitResult::audio_stream_index)
    .field("chapters",    &InitResult::chapters)
    .field("indexes",     &InitResult::indexes)
    .field("info",        &InitResult::info)
    .field("videoExtradata", &InitResult::video_extradata)
    .field("timestampOffset", &InitResult::timestamp_offset);

  emscripten::value_object<ReadResult>("ReadResult")
    .field("generation", &ReadResult::generation)
    .field("backpressure", &ReadResult::backpressure)
    .field("data",            &ReadResult::data)
    .field("subtitles",       &ReadResult::subtitles)
    .field("offset",          &ReadResult::offset)
    .field("pts",             &ReadResult::pts)
    .field("duration",        &ReadResult::duration)
    .field("cancelled",       &ReadResult::cancelled)
    .field("finished",        &ReadResult::finished)
    .field("clampedAudioDts", &ReadResult::clamped_audio_dts)
    .field("clampedVideoDts", &ReadResult::clamped_video_dts);

  emscripten::value_object<ThumbnailReadResult>("ThumbnailReadResult")
    .field("data",      &ThumbnailReadResult::data)
    .field("offset",    &ThumbnailReadResult::offset)
    .field("pts",       &ThumbnailReadResult::pts)
    .field("duration",  &ThumbnailReadResult::duration)
    .field("cancelled", &ThumbnailReadResult::cancelled);

  emscripten::value_object<ThumbnailInitResult>("ThumbnailInitResult")
    .field("videoInfo", &ThumbnailInitResult::video_info)
    .field("duration",       &ThumbnailInitResult::duration)
    .field("videoMimeType",  &ThumbnailInitResult::video_mime_type)
    .field("videoExtradata", &ThumbnailInitResult::video_extradata)
    .field("indexes",        &ThumbnailInitResult::indexes);

  emscripten::value_object<ThumbnailDecodeResult>("ThumbnailDecodeResult")
    .field("data",      &ThumbnailDecodeResult::data)
    .field("width",     &ThumbnailDecodeResult::width)
    .field("height",    &ThumbnailDecodeResult::height)
    .field("pts",       &ThumbnailDecodeResult::pts)
    .field("duration",  &ThumbnailDecodeResult::duration)
    .field("cancelled", &ThumbnailDecodeResult::cancelled);

  emscripten::class_<Remuxer>("Remuxer")
    .constructor<emscripten::val>()
    // every method that can reach the JS read has to be marked
    .function("init",    &Remuxer::init SUSPENDS)
    .function("read",    &Remuxer::read SUSPENDS)
    .function("readVideo", &Remuxer::read_video SUSPENDS)
    .function("seek",    &Remuxer::seek SUSPENDS)
    .function("destroy", &Remuxer::destroy)
    .function("initThumbnail", &Remuxer::init_thumbnail SUSPENDS)
    .function("readLines", &Remuxer::read_lines SUSPENDS)
    .function("readKeyframe", &Remuxer::read_keyframe SUSPENDS)
    .function("decodeKeyframe", &Remuxer::decode_keyframe SUSPENDS)
    .function("setAudioStreamIndex", &Remuxer::set_audio_stream_index);
}

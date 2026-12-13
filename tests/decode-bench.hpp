// Only linked with BENCH=1. Cache compressed packets so input I/O and demuxing are outside the timer.
class DecodeBench : public Remuxer {
  vector<AVPacket*> packets;
  AVFrame* frame = av_frame_alloc();

  void output(const string& mode, const val& send) {
    const int w = frame->width, h = frame->height;
    auto fmt = static_cast<AVPixelFormat>(frame->format);
    if (fmt != AV_PIX_FMT_YUV420P && fmt != AV_PIX_FMT_YUV420P10LE)
      throw runtime_error("Expected planar 4:2:0");
    if (mode == "yuv") {
      const int bytes = fmt == AV_PIX_FMT_YUV420P ? 1 : 2;
      for (int i = 0; i < 3; ++i) {
        int rows = i ? (h + 1) / 2 : h;
        int width = (i ? (w + 1) / 2 : w) * bytes;
        int stride = frame->linesize[i];
        if (stride < width) throw runtime_error("Unexpected plane stride");
        send(i, width, rows, stride, val(typed_memory_view((rows - 1) * stride + width, frame->data[i])));
      }
    } else if (mode == "rgba") {
      thumbnail_sws = sws_getCachedContext(thumbnail_sws, w, h, fmt, w, h,
        AV_PIX_FMT_RGBA, SWS_BILINEAR, nullptr, nullptr, nullptr);
      thumbnail_vector.resize(w * h * 4);
      uint8_t* dest[4] = { thumbnail_vector.data() };
      int stride[4] = { w * 4 };
      if (!thumbnail_sws || sws_scale(thumbnail_sws, frame->data, frame->linesize, 0, h, dest, stride) != h)
        throw runtime_error("RGBA conversion failed");
      send(0, w * 4, h, w * 4, val(typed_memory_view(thumbnail_vector.size(), thumbnail_vector.data())));
    }
  }

public:
  using Remuxer::Remuxer;
  ~DecodeBench() {
    for (auto p : packets) av_packet_free(&p);
    av_frame_free(&frame);
  }

  string prepare(val read) {
    read_data_function = read;
    init_input();
    find_video_stream();
    if (!frame || video_stream_index < 0 || !open_video_decoder())
      throw runtime_error("No decoder");
    for (;;) {
      AVPacket* p = av_packet_alloc();
      if (!p) throw bad_alloc();
      int ret = av_read_frame(input_format_context, p);
      if (ret >= 0 && p->stream_index == video_stream_index) packets.push_back(p);
      else av_packet_free(&p);
      if (ret == AVERROR_EOF) break;
      if (ret < 0) throw runtime_error(ffmpegErrStr(ret));
    }
    packets.push_back(nullptr); // drain delayed frames, including B-frames
    return video_decoder_avc->name;
  }

  int run(string mode, val send) {
    avcodec_flush_buffers(video_decoder_avcc);
    int count = 0;
    for (auto p : packets) {
      int ret = avcodec_send_packet(video_decoder_avcc, p);
      if (ret < 0) throw runtime_error(ffmpegErrStr(ret));
      while ((ret = avcodec_receive_frame(video_decoder_avcc, frame)) == 0) {
        if (mode != "decode") output(mode, send);
        ++count;
      }
      if (ret != (p ? AVERROR(EAGAIN) : AVERROR_EOF)) throw runtime_error(ffmpegErrStr(ret));
    }
    return count;
  }
};

EMSCRIPTEN_BINDINGS(decode_bench) {
  emscripten::class_<DecodeBench>("DecodeBench")
    .constructor<val>()
    .function("prepare", &DecodeBench::prepare SUSPENDS)
    .function("run", &DecodeBench::run);
}

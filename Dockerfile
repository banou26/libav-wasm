FROM emscripten/emsdk:4.0.3 AS build

ARG FFMPEG_VERSION=9.1
ARG PREFIX=/opt/ffmpeg
ARG MAKEFLAGS="-j4"

ENV CC=emcc \
    CXX=em++ \
    AR=emar \
    NM=emnm \
    RANLIB=emranlib

WORKDIR /tmp
RUN wget -q https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz && \
  echo "1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433  ffmpeg-${FFMPEG_VERSION}.tar.xz" | sha256sum -c - && \
  tar xf ffmpeg-${FFMPEG_VERSION}.tar.xz && rm ffmpeg-${FFMPEG_VERSION}.tar.xz

COPY ./patches/ /tmp/patches/
WORKDIR /tmp/ffmpeg-${FFMPEG_VERSION}
RUN for patch in /tmp/patches/*.patch; do patch -F0 -p1 < "$patch" || exit 1; done

# Keep compiler and linker features in sync even when comparing scalar and SIMD builds.
ARG SIMD=-msimd128
ARG SMALL=--enable-small
# The rarer formats of scripts/ffmpeg-inputs.flags come on top of the lists below. FULL_INPUTS=0 is for benchmarks.
COPY scripts/ffmpeg-inputs.flags /tmp/ffmpeg-inputs.flags
ARG FULL_INPUTS=1
RUN echo "$SIMD" > "${PREFIX}-simd" && \
  emconfigure ./configure \
  --prefix=${PREFIX} \
  --target-os=none \
  --arch=wasm32 \
  --enable-cross-compile \
  --disable-pthreads \
  --disable-stripping \
  --disable-programs \
  --disable-doc \
  --disable-debug \
  --disable-autodetect \
  --disable-network \
  --disable-avdevice \
  --disable-everything \
  ${SMALL} \
  $(if [ "$FULL_INPUTS" = 1 ]; then grep -v '^#' /tmp/ffmpeg-inputs.flags; fi) \
  --enable-demuxer=aac,ac3,aiff,amr,ape,asf,ass,av1,avi,caf,dts,dtshd,dv,eac3,flac,flv,live_flv,h263,h264,hevc,ivf,m4v \
  --enable-demuxer=matroska,mlp,mov,mp3,mpegps,mpegts,mpegtsraw,mpegvideo,mxf,nut,obu,ogg,rawvideo,rm,srt,truehd,tta,vc1,wav \
  --enable-demuxer=webvtt,wv \
  --enable-muxer=mp4,mov \
  --enable-decoder=dvvideo,flv,h263,h264,hevc,mjpeg,mpeg1video,mpeg2video,mpeg4,msmpeg4v1,msmpeg4v2,msmpeg4v3,rawvideo,theora,vc1,vp3,vp8,vp9,wmv1,wmv2,wmv3,aac \
  --enable-decoder=aac_latm,ac3,alac,amrnb,amrwb,ape,dca,eac3,flac,mlp,mp1,mp2,mp3float,mp3,opus,truehd,tta,vorbis,wavpack \
  --enable-decoder=wmalossless,wmapro,wmav1,wmav2,wmavoice,pcm_alaw,pcm_bluray,pcm_dvd,pcm_f16le,pcm_f24le,pcm_f32be,pcm_f32le \
  --enable-decoder=pcm_f64be,pcm_f64le,pcm_lxf,pcm_mulaw,pcm_s8,pcm_s8_planar,pcm_s16be,pcm_s16be_planar,pcm_s16le \
  --enable-decoder=pcm_s16le_planar,pcm_s24be,pcm_s24daud,pcm_s24le,pcm_s24le_planar,pcm_s32be,pcm_s32le,pcm_s32le_planar \
  --enable-decoder=pcm_s64be,pcm_s64le,pcm_sga,pcm_u8,pcm_u16be,pcm_u16le,pcm_u24be,pcm_u24le,pcm_u32be,pcm_u32le,pcm_vidc \
  --enable-decoder=adpcm_ima_wav,adpcm_ms,ssa,ass,movtext,subrip,text,webvtt,av1 \
  --enable-encoder=aac \
  --enable-parser=aac,aac_latm,ac3,av1,dca,flac,h263,h264,hevc,mjpeg,mlp,mpeg4video,mpegaudio,mpegvideo,opus,png,vc1,vorbis \
  --enable-parser=vp8,vp9 \
  --enable-filter=aresample,aformat,anull,atempo,volume \
  --enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb,extract_extradata,av1_frame_merge,vp9_superframe \
  --enable-protocol=file \
  --extra-cflags="$SIMD -I${PREFIX}/include -sUSE_ZLIB=1" \
  --extra-ldflags="$SIMD -L${PREFIX}/lib -sUSE_ZLIB=1" \
  --nm="emnm -g" \
  --ar=emar \
  --as=llvm-as \
  --cc="${CC}" \
  --cxx="${CXX}" \
  --ranlib="${RANLIB}" \
  --objcc=emcc \
  --dep-cc=emcc

# --disable-asm would switch FFmpeg back to its generic C paths, even with -msimd128.
RUN grep -q '^#define ARCH_WASM 1$' config.h && \
    if echo "$SIMD" | grep -q -- '-msimd128'; then grep -q '^#define HAVE_SIMD128 1$' config.h; fi

# --enable-small slows HEVC down the most. With these three compiled for speed it decodes 1.25 to 1.39 times as fast, for 32 KB more to download.
# AAC spends most of its time searching quantizers. Keep the same encoder settings and floating-point rules.
RUN echo 'libavcodec/hevc/dsp.o libavcodec/hevc/pred.o libavcodec/hevc/cabac.o: CFLAGS += -O3' >> ffbuild/config.mak && \
    echo 'libavcodec/wasm/hevc/idct.o libavcodec/wasm/hevc/sao.o: CFLAGS += -O3' >> ffbuild/config.mak && \
    echo 'libavcodec/aaccoder.o libavcodec/aacenc.o libavcodec/aacencdsp.o libavcodec/aacpsy.o: CFLAGS += -O3' >> ffbuild/config.mak
RUN emmake make && emmake make install

# The image is the toolchain only. npm run make-docker mounts the repo here.
WORKDIR /build

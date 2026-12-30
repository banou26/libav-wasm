DEBUG =
DEBUG_FLAGS = -g -gsource-map --source-map-base http://localhost:1234/dist/ -s ASSERTIONS=2

# ASYNCIFY_REMOVE: functions that make an indirect call which can never reach the JS read.
#
# Asyncify instruments every function that might be on the stack during an unwind, and it treats any
# indirect call as able to reach anywhere. ffmpeg dispatches through function pointers everywhere, so
# bare -s ASYNCIFY instrumented 5744 of 13754 functions, which is 82.6% of the CODE, and every one of
# them pays the state check and the local spill on every call. Only the avio read path can actually
# unwind: fill_buffer -> AVIOContext.read_packet -> Remuxer::avio_read -> val::await().
#
# Each name below is a place that calls a pointer which is never the JS read: av_vlog calls the log
# callback, buffer_replace and av_refstruct_unref call free callbacks, ff_get_buffer calls
# get_buffer2, __vfprintf_internal calls its output sink and ff_tx_init_subtx calls a transform's init.
# The H.264 and HEVC routines dispatch pixel operations on packets already in memory. The hls_ names
# are HEVC syntax decoding. AAC and the resampler similarly call transforms on supplied samples.
# Only list the extra functions for --enable-small, since the speed build inlines some of them.
#
# Measured: instrumented code share 82.6% -> 66.9%, wasm 13139757 -> 11817023 bytes (-10.1%), and a
# full remux of h264-pcm.mkv 737.7ms -> 634.7ms median over 12 runs (-14.0%, ranges not overlapping).
#
# ASYNCIFY_IGNORE_INDIRECT is NOT usable here, however tempting the numbers are (it reaches 22.0% of
# code and -21.6% size). It means "indirect calls can never be on the stack during an unwind", and in
# this module one always is: the read callback is reached only through AVIOContext.read_packet. Builds
# using it link cleanly, pass no test, and hang rather than fail. No ASYNCIFY_ADD list can fix that.
#
# A wrong name here is silent at runtime but loud at build time: emcc prints "Asyncify removelist
# contained a non-existing function name". Watch for it after any ffmpeg upgrade.

# Two builds of the same source, picked at runtime by the worker on `WebAssembly.Suspending`.
#
# JSPI hands the suspend to the engine, so nothing is instrumented at all: 0 instrumented functions
# against Asyncify's 3832, 9583542 bytes against 11817023, and h264-pcm.mkv remuxes in 556.1ms against
# 634.7ms (and 737.7ms before the remove-list). Chrome and Edge have it from 137, Firefox from 153.
# Safari has none, which is what the Asyncify build stays for.
#
# The JSPI target MUST use -fwasm-exceptions. With -fexceptions the invoke_* trampolines are treated as
# suspending imports and the module traps inside __wasm_call_ctors before any of our code runs: measured
# as 36 of 36 tests failing. Native wasm EH emits no invoke_* at all, which is why it works.
all: dist/libav.js dist/libav-jspi.js

# a rebuilt image (a new patch in patches/) has to relink both builds, though src/main.cpp did not change
PREFIX ?= /opt/ffmpeg
FFMPEG_SOURCE ?= $(dir $(firstword $(wildcard /tmp/ffmpeg-*/configure)))
FFMPEG_LIBS = $(wildcard $(PREFIX)/lib/*.a)
SIMD := $(shell cat $(PREFIX)-simd)
SMALL ?= $(shell grep -l '^CONFIG_SMALL=yes$$' /tmp/ffmpeg-*/ffbuild/config.mak 2>/dev/null)
ASYNCIFY_REMOVE = '__vfprintf_internal','av_refstruct_unref','ff_get_buffer','ff_tx_init_subtx'
ifneq ($(SMALL),)
ASYNCIFY_REMOVE := 'av_vlog','buffer_replace',$(ASYNCIFY_REMOVE)
ASYNCIFY_REMOVE := 'ff_h264_hl_decode_mb','ff_h264_filter_mb','h264_find_frame_end',$(ASYNCIFY_REMOVE)
ASYNCIFY_REMOVE := 'ff_hevc_hls_residual_coding','ff_hevc_hls_filter',$(ASYNCIFY_REMOVE)
ASYNCIFY_REMOVE := 'hls_coding_quadtree','hls_prediction_unit','hls_transform_tree',$(ASYNCIFY_REMOVE)
ASYNCIFY_REMOVE := 'aac_encode_frame','swri_audio_convert','swri_rematrix',$(ASYNCIFY_REMOVE)
endif

# DYNAMIC_EXECUTION=0: embind otherwise compiles every invoker and emval method caller with `new Function`,
# which a content security policy without 'unsafe-eval' refuses, and fkn.app serves every app's worker
# with exactly that policy. 'wasm-unsafe-eval' is all the wasm itself needs.
COMMON = --bind \
	-s DYNAMIC_EXECUTION=0 \
	-Oz $(SIMD) \
	$(if $(DEBUG),$(DEBUG_FLAGS)) \
	-L$(PREFIX)/lib \
	-I$(PREFIX)/include/ \
	-s FILESYSTEM=0 \
	-s ENVIRONMENT=web \
	-s INITIAL_MEMORY=125mb \
	-s STACK_SIZE=50mb \
	-s ALLOW_MEMORY_GROWTH=1 \
	-s EXPORTED_RUNTIME_METHODS=getExceptionMessage \
	-s MODULARIZE=1 \
	-s USE_ZLIB=1 \
	-lavcodec -lavformat -lswresample -lswscale -lavutil $(wildcard $(PREFIX)/lib/libdav1d.a) -lm

SOURCES = src/main.cpp Makefile scripts/whole-vectors.mjs $(FFMPEG_LIBS)

# Exercise the patched muxer in Wasm, including a write failure that the browser
# API cannot inject. The toolchain image keeps the matching private FFmpeg headers.
.PHONY: check-muxer
check-muxer:
	emcc -O1 $(SIMD) -I$(FFMPEG_SOURCE) -DHAVE_AV_CONFIG_H -D_GNU_SOURCE \
		-s ENVIRONMENT=node -s USE_ZLIB=1 -s STACK_SIZE=4mb -s INITIAL_MEMORY=64mb \
		tests/ffmpeg/muxer.c -L$(PREFIX)/lib -lavformat -lavcodec -lswresample -lswscale -lavutil -lm \
		-o /tmp/check-muxer.js && \
	node /tmp/check-muxer.js

dist/libav.js: $(SOURCES)
	mkdir -p dist && \
	emcc $(COMMON) \
	-s ASYNCIFY \
	-s ASYNCIFY_REMOVE="[$(ASYNCIFY_REMOVE)]" \
	-fexceptions \
	-o dist/libav.js \
	src/main.cpp && \
	node scripts/whole-vectors.mjs dist/libav.wasm

dist/libav-jspi.js: $(SOURCES)
	mkdir -p dist && \
	emcc $(COMMON) \
	-s JSPI \
	-fwasm-exceptions \
	-s EXPORT_EXCEPTION_HANDLING_HELPERS \
	-DLIBAV_JSPI \
	-o dist/libav-jspi.js \
	src/main.cpp && \
	node scripts/whole-vectors.mjs dist/libav-jspi.wasm

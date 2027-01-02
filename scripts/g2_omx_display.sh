#!/system/bin/sh
# g2_omx_display.sh — OMX pipeline display for G2 analog video.
# Falls back to HaloOS's proven approach: push frames through DJI's own
# media-launch-1.0 with the OMX liveview renderer, which calls all the right
# display HAL functions internally (proc_area_set, fcolor_set, port_enable, etc).
#
# This is the Plan B display path for G2 if direct push_frame doesn't work.
# Based on RE of HaloOS's halo_analog.sh video_start/video_stop functions.
#
# Usage: g2_omx_display.sh start|stop
#
# SPDX-License-Identifier: AGPL-3.0-or-later
set -eu

PIPE_DIR="/data/local/tmp/analog_omx"
PIPE_JSON="$PIPE_DIR/pipeline.json"
MEDIA_LAUNCH="/system/bin/media-launch-1.0"
MDC_CHANNEL="prism_analog_chn"

log() { echo "[omx-display] $*"; }

video_start() {
    mkdir -p "$PIPE_DIR"

    # Create the OMX pipeline descriptor
    # This tells media-launch to:
    #   1. Read NV12 frames from MDC channel "prism_analog_chn"
    #   2. Push them through the OMX liveview renderer to the display
    # The liveview renderer (libOmxLiveDispSink.so) handles all display HAL:
    #   aquire_plane, blending_set, proc_area_set, fcolor_set, port_enable,
    #   output_ctrl, push_frame, etc.
    cat > "$PIPE_JSON" <<'PIPE'
{
  "Edges": [{"fromNode":0,"fromPort":0,"toNode":1,"toPort":0}],
  "Nodes": [
    {
      "name": "OMX.dji.video_reader.mdc",
      "nodeId": 0,
      "role": "source",
      "parameter": {
        "url": "{\"channel_id\":1,\"device\":\"local_mdc\",\"name\":\"prism_analog_chn\",\"type\":0}",
        "portDef": [{
          "portIndex": 0,
          "width": 1920,
          "height": 1080,
          "colorFormat": "YUV420SP",
          "framerate": 3932160,
          "bufferCount": 4
        }]
      }
    },
    {
      "name": "OMX.dji.iv_renderer.yuv.liveview",
      "nodeId": 1,
      "role": "sink",
      "parameter": {
        "portDef": [{
          "portIndex": 0,
          "width": 1920,
          "height": 1080,
          "colorFormat": "YUV420SP"
        }]
      }
    }
  ]
}
PIPE

    # Park DJI's live view by killing the renderer
    # (HaloOS uses ms_workmode 11, but that's their own mechanism;
    #  we kill the existing media pipeline occupying the plane instead)
    pkill -f "media-launch" 2>/dev/null || true
    sleep 1

    # Launch the OMX pipeline
    # -m: main thread mode
    # -s 2000000000: 2 billion microseconds = run indefinitely
    log "Starting OMX pipeline: MDC '$MDC_CHANNEL' -> liveview renderer"
    setsid taskset 7 "$MEDIA_LAUNCH" -m -s 2000000000 -c "$PIPE_JSON" \
        > "$PIPE_DIR/omx.log" 2>&1 &
    echo $! > "$PIPE_DIR/omx.pid"
    sleep 2

    # Verify it started
    if kill -0 "$(cat "$PIPE_DIR/omx.pid" 2>/dev/null)" 2>/dev/null; then
        log "OMX pipeline running (PID $(cat "$PIPE_DIR/omx.pid"))"
    else
        log "ERROR: OMX pipeline failed to start. Log:"
        cat "$PIPE_DIR/omx.log" 2>/dev/null | tail -10
        return 1
    fi
}

video_stop() {
    if [ -f "$PIPE_DIR/omx.pid" ]; then
        kill "$(cat "$PIPE_DIR/omx.pid")" 2>/dev/null || true
        rm -f "$PIPE_DIR/omx.pid"
    fi
    pkill -f "media-launch.*$PIPE_JSON" 2>/dev/null || true
    log "OMX pipeline stopped"
}

case "${1:-}" in
    start) video_start ;;
    stop)  video_stop ;;
    *)     log "Usage: $0 start|stop"; exit 1 ;;
esac

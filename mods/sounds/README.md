# Sounds (`sounds`)

Choose how the goggles' button clicks sound and how loud the buzzer is: More → tinkerglass →
Mods → Sounds. Settings: **Melody / Mute**, **Buzzer volume** and **Apply to all sounds**.

| Choice | Move | Select | Back |
|---|---|---|---|
| Original | stock | stock | stock |
| Soft click | short, quiet click | rounder click | a little lower |
| Chime | single soft note | two notes, rising | two notes, falling |
| Bubble | short glide up | glide up | glide down |
| Wood | quick knock | marimba-like knock that dies away | the same, lower |
| Tick | very quiet high tick | tick | lower tick |
| Off | silent | silent | silent |

Default: Wood at 50 % volume (the slider: 100 % = as designed, Original at 100 % is exactly stock). Each set also has its own "connected" chime. Warnings (low battery, overheating, weak signal,
…), recording and every other sound keep their stock pattern in every choice. A new choice
applies at once and plays once as a preview; no restart.

**Apply to all sounds** (on by default): the volume and Off apply to every buzzer sound, not only the
buttons, so warnings are as loud as the clicks and Off makes the goggles silent, low-battery
warnings included. Turn it off to keep every other sound at the stock volume and never silent.

On Goggles 2 the UI plays WAV files through `audio_play`. `libapp_util.so` still has
`BuzzerManager` and `buzzer.json`, but `BuzzerManager::playBack` is a no-op stub on G2 and the UI
uses the WAV path, so the melody sets have no path there and only Off applies: it mutes the
move, select and back clicks while the connected chime, warnings and unknown WAVs stay stock;
with Apply to all sounds on, Off mutes every WAV, warnings included. Set Melody / Mute to Off
(leaving Apply to all sounds on) to make the Goggles 2 silent. Every other choice, and the
volume, leave the WAV sounds untouched.

How it works: the mod interposes `buzzer_play` (libapp_util.so) in `dji_glasses` and plays its
note lists ([patterns.h](patterns.h)) through DJI's own `BuzzerManager::playBack`, so the
buzzer is driven exactly as the stock UI drives it. For Apply to all sounds it also wraps
`gs_buzzer_playback`, the one function every note of DJI's player ends in, and scales the
duty of DJI's notes there (or sleeps through them for Off). On Goggles 2 it also interposes
`audio_play`; that muting path becomes active even when the buzzer API is missing, while the
worker thread and previews exist only with the buzzer API (not started on G2). Details and the options considered:
[docs/architecture.md](../../docs/architecture.md#sounds).

What has been checked on the goggles is in [docs/safety.md](../../docs/safety.md).

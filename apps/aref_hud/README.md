# HUD

Aref's head-up display in one app, in place of four (woodr's HUD, Warm-Up HUD, Dev HUD and Launch: the ideas are
theirs, the code is this app's own). One picture on the HUD, in the part that's clear of BMW's own content:

- **Warming up** (engine running, oil below the warm temperature): the oil temperature and a rev bar whose limit
  climbs from the cold redline to the warm one as the oil warms (green, amber near the limit, red past it); then
  **Warmed up** for 4 seconds, once a drive.
- **Stopped** (speed about 0 for 1.5 s, red lights too; or Always, or Only in Park, or Never: a setting): the Store's install in progress with its progress bar, the network (Wi-Fi name, or
  offline) and the car battery's charge. Read from the Store's own status socket and the car's battery broadcast.

Settings: Warm-up (on/off, warm at 70/80/90 C, cold and warm redlines, F or C) and when to show the Store, network and battery (when stopped, only in Park, always, never). They come back
after a reinstall: the kit takes `settings.restore.json`, which the owner's homelab keeps from the last saved copy.

Read-only: no requests to any control unit; the Store's socket is only read. Needs the Cluster renderer tool.

# Store screenshots

```sh
task screenshots
```

Starts a throwaway stack, seeds the `showcase` preset (scripts/seed), takes
every shot and removes the stack. Images land in `output/` (gitignored).

## What goes where

| Output                            | Size      | Upload to                                            |
| --------------------------------- | --------- | ---------------------------------------------------- |
| `output/iphone-6.9/*.jpg`         | 1320×2868 | App Store Connect → iPhone 6.9" Display              |
| `output/ipad-13/*.jpg`            | 2752×2064 | App Store Connect → iPad 13" Display                 |
| `output/play-phone/*.jpg`         | 1080×1920 | Play Console → Phone screenshots                     |
| `output/play-tablet/*.jpg`        | 2560×1440 | Play Console → 7-inch and 10-inch tablet screenshots |
| `output/play-feature-graphic.jpg` | 1024×500  | Play Console → Feature graphic                       |
| `output/play-icon.png`            | 512×512   | Play Console → App icon                              |

Upload the shots in file-name order. `output/raw/` has every screen as the
device shows it, without a caption.

Apple scales the 6.9" and 13" sets down for smaller devices. Play features an
app only with at least four 9:16 shots of 1080 px or more, which `play-phone`
has. Play asks for no device frames, so its images show the screen alone.

## Changing them

- Captions: `captions.ts`, from the landing page's feature list. Play allows
  no ranking words, prices or calls to action, and at most 20% of the image
  for text.
- Sizes: `devices.ts`.
- People, avatars and messages: `scripts/seed/src/presets/showcase.ts`.
- The game crobhu streams: `assets/stream.jpg`.

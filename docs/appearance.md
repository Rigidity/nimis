# Appearance

Pick a theme in **Settings → Appearance**. **System** follows the device's light or dark setting, and **Light** and **Dark** hold one of them. These three are always there. Saved themes are listed after them.

A saved theme has a light palette, a dark one or both. With both it follows the device's setting. With one it always looks that way.

## On a phone

A phone shows the same theme as the computer it's connected to, and picking one on either changes both. To give a phone its own, open **Settings → Appearance** on the phone and turn on **Use a different theme on this device** first. The phone remembers its last theme, so it opens in it even before the computer answers.

Linked Macs each have their own themes.

## Readability

Theme colors are solid. Nimis works out the rest of the interface from them and checks every text color against every surface it appears on, including badges, notices, hovered rows, diffs and code. Text gets at least 4.5:1 contrast, and focus outlines, field outlines and bars at least 3:1 (WCAG AA).

A color that falls short isn't refused. Nimis moves it just far enough to be readable and shows how many colors it adjusted under the theme's name. Dividers and disabled controls aren't held to a contrast.

The built-in Light and Dark aren't adjusted.

## Background images

Choose one under **Background image** on the same page. It's shown behind the whole app as part of the theme you're using. For a built-in, Nimis makes a new theme with its colors and your image. It also makes a new one when a phone with its own theme changes the image of a theme that other devices show, so only the phone changes.

Panels over the image let only as much of it through as keeps text readable, whatever the picture. Code, changes, cards, menus and dialogs stay solid, and the page with no thread open shows the image in full.

An image picked in Settings is scaled down to at most 2560 pixels and 1.5 MB. PNG, JPEG and still WebP work. SVG, GIF and animated images don't. Images are kept in Nimis's data folder and deleted once no theme uses them. A phone keeps a copy of the one it shows until it shows another theme or finds, while Nimis is open on it, that it was unpaired.

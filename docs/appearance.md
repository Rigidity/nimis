# Appearance

Pick a theme in **Settings → Appearance**. **System** follows the device's light or dark setting, and **Light** and **Dark** hold one of them. These three are always there. Saved themes are listed after them.

A saved theme has a light palette, a dark one or both. With both it follows the device's setting. With one it always looks that way.

## Ask for one

Ask the assistant or any thread for a theme, such as “make Nimis look like a forest at dusk” or “use the photo I attached as the background and match its colors”. It applies right away on the computer and every paired device, unless you name one device. The agent tells you which colors Nimis adjusted. New themes never replace your saved ones, and you can go back in **Settings → Appearance**. See [the tools](agent-tools.md#settings-and-themes).

## On a phone

A phone shows the same theme as the computer it's connected to, and picking one on either changes both. To give a phone its own, open **Settings → Appearance** on the phone and turn on **Use a different theme on this device** first. The phone remembers its last theme, so it opens in it even before the computer answers.

Linked computers each have their own themes.

## Readability

Theme colors are solid. Nimis works out the rest of the interface from them and checks every text color against every surface it appears on, including badges, notices, hovered rows, diffs and code. Text gets at least 4.5:1 contrast, and focus outlines, field outlines and bars at least 3:1 (WCAG AA).

A color that falls short isn't refused. Nimis moves it just far enough to be readable and shows how many colors it adjusted under the theme's name. Dividers and disabled controls aren't held to a contrast.

The built-in Light and Dark aren't adjusted. Light's own colors give interface text at least 4.5:1. Its code highlighting isn't held to that.

## Background images

Choose one under **Background image** on the same page. It's shown behind the whole app as part of the theme you're using. For a built-in, Nimis makes a new theme with its colors and your image. It also makes a new one when a phone with its own theme changes the image of a theme that other devices show, so only the phone changes.

Panels over the image let only as much of it through as keeps text readable, whatever the picture. The sidebar's rows and a thread's messages, cards and message box are see-through in the same way, and the selected row is outlined. Code, diagrams, changes, menus, dialogs and cards on other pages stay solid, and the page with no thread open shows the image in full.

Choose a PNG, JPEG or WebP. Settings saves it as a still JPEG of at most 2560 pixels and 1.5 MB, so an animated one stops moving. Images are kept in Nimis's data folder and deleted once no theme uses them. A phone keeps a copy of the one it shows until it shows another theme or finds, while Nimis is open on it, that it was unpaired.

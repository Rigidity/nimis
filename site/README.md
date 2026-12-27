# Public site

From the repository root with Node.js 24 and pnpm 12, run `pnpm install --frozen-lockfile --ignore-scripts` for site work alone. Then use:

- `pnpm run site:check` to validate the file list, HTML, local assets, links and Markdown for both base paths.
- `pnpm run site:preview` to build and serve on loopback. Open the printed URL including `/nimis/`. Restart to rebuild after edits.
- `SITE_BASE=/ pnpm run site:preview` to try the domain root. `pnpm run site:build` writes only to `dist/site`.

Edit public copy in `home.html` and `pages/*.md`. The latter become both HTML and the files listed in `llms.txt`. Use sibling links like `[Help](help.md)`. Keep titles plain text. Register new pages in the build and expected public file list. Check external links manually. Keep long technical references in the repository. Never copy internal notes, prompts, local identifiers or live user data into public output. Capture product images in a fresh disposable sandbox per CLAUDE.md and inspect them before committing.

## Publish from main

In Settings → Pages select GitHub Actions. Restrict the github-pages environment to main. The Website workflow checks PRs without deployment access. A site change pushed to main rebuilds and deploys. To launch after merge or retry, run Website manually on the latest main. Only the deploy job gets Pages and identity token write permissions. Verify the dashboard image, a direct guide URL, Markdown, legal links and HTTPS at https://rigidity.github.io/nimis/.

## Move to nimis.run later

Only once the owner is ready, [verify domain ownership](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/verifying-your-custom-domain-for-github-pages) and follow [GitHub’s custom domain instructions](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site) for the apex in Pages settings and DNS. No CNAME file is used. At cutover set the Actions repository variable `SITE_BASE` to `/` and run Website on main. Check https://nimis.run/, direct guide links and assets, enable HTTPS enforcement when available, and check redirects from the project URL. To return to the project path, coordinate removing custom DNS and Pages mapping, remove the variable and redeploy main.

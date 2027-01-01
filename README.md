# My Spends

A small personal expense tracker with categories, subcategories and monthly
limits. It runs from the iPhone Home Screen and works offline. Plain HTML, CSS and JavaScript. Entries stay on the phone in IndexedDB
and are never uploaded.

## Publish it (free, GitHub Pages)

1. Sign in at github.com, or create a free account. Your username will be
   part of the public link.
2. Click **+** (top right) > **New repository**. Name it `my-spends`, choose
   **Public**, and click **Create repository**.
3. Click **uploading an existing file**. Drag in every file from *inside* this
   folder (not the folder itself), then click **Commit changes**.
4. Open **Settings > Pages**. Under "Build and deployment" choose
   **Deploy from a branch**, branch **main**, folder **/ (root)**, then **Save**.
5. Wait a minute or two and refresh. The link will be
   `https://YOUR-USERNAME.github.io/my-spends/`.

## Install it on the iPhone

Open the link in Safari > Share > **Add to Home Screen**. If you see an
**Open as Web App** switch, leave it on. Open the app from the icon once while
online, and add your entries there, not in Safari.

## Publish an update

Raise the number in `version.js`, then upload the changed files to the same
repository. The app shows "Update ready" the next time it is opened online.
Saved entries are not touched.

## Keep the data safe

- Deleting the Home Screen icon can delete its entries. Export first.
- Do not rename the repository or the GitHub username: a new link starts as a
  new, empty app.
- Never upload a backup file to this repository. It is public.
- Import adds missing entries and never overwrites existing ones. It does not
  change the "First used" date, which belongs to this installation.

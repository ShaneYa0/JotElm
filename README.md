# JotElm

[简体中文](./README.zh-CN.md) · [Download](https://github.com/ShaneYa0/JotElm/releases/latest) · [Install](#install) · [Check-ins](#check-ins) · [Items](#items) · [Notes](#notes) · [Folder protection](#folder-protection)

**Track habits, resume projects, and find notes by date in Obsidian.** JotElm works with your existing folders and Markdown files. It runs offline without an account.

Obsidian desktop 1.8.7+ · English and Simplified Chinese · [MIT](./LICENSE)

![Sample sticker calendar for February. A gray book on the 23rd shows reading is still planned. The colored kettlebell and guitar show completed habits.](./images/habits-en.png)

*The green dot on February 16 means the kettlebell has a journal entry. Double-click a sticker in JotElm to read or add one.*

## Install

1. Download [main.js](https://github.com/ShaneYa0/JotElm/releases/latest/download/main.js), [manifest.json](https://github.com/ShaneYa0/JotElm/releases/latest/download/manifest.json), and [styles.css](https://github.com/ShaneYa0/JotElm/releases/latest/download/styles.css) from the [latest release](https://github.com/ShaneYa0/JotElm/releases/latest).
2. Create `.obsidian/plugins/roadmap-journal/` inside your vault and put all three files directly inside it. The folder name matches JotElm’s plugin ID.
3. Restart Obsidian. Enable **JotElm** under **Settings → Community plugins**.
4. Click **JotElm reports** in the left sidebar or run **Open JotElm reports** from the command palette. Choose **Items**, **Notes**, or **Check-ins**.

**Updating?** Back up and keep `data.json`. Replace only the three release files, then reload the plugin. See [Data and backups](#data-and-backups) before moving to another device.

JotElm follows Obsidian’s language. To switch, open **Settings → JotElm → Language**.

## Check-ins

Open **Check-ins → Manage goals → New goal**. For two training days followed by a rest day, choose **Cycle** and set **Active** to **2** and **Rest** to **1**. The pattern continues across weeks. Choose **Weekly** for fixed weekdays.

| On the calendar | What happens |
| --- | --- |
| Click a sticker | The sticker turns from gray to color. Click again to undo the check-in without losing your entry. |
| Double-click a sticker | Add text, photos, or note links, even on a gray sticker. Saving leaves the check-in unchanged. |
| Click a date | Review that day’s checklist, catch up on a past day, or choose **Write to daily note**. |
| Drag to another date | Move just that occurrence and its entry. The rest of the schedule stays in place. |
| Right-click a sticker | Choose **Move to date…** to cross months or **Delete this occurrence** to skip one day. |

**Logged yesterday’s workout today?** Drag today’s colored sticker onto yesterday’s gray one for the same goal. Today returns to gray. After a move or deletion, you have **9 seconds** to click **Undo** in the notification.

<details>
<summary>Journal entries, custom stickers, and the collection</summary>

- **Sticker journal** lets you search entries by date, goal, or text. Filter by goal to read one habit’s history.
- **Review → Habit activity** shows the last 52 weeks or a calendar year. Click a scheduled day to open its entry. Rest days do not break a streak or count as misses.
- **Review → Sticker collection** counts the days you checked in for each habit, including past entries. Unlock Classic on day **1**, Gloss at **7**, Silver at **30**, Gold at **90**, Platinum at **180**, Diamond at **270**, and Anniversary at **365**. The days needn’t be consecutive. Hover to preview any finish, including locked designs. Pick a favorite or automatically use the latest finish.
- In the goal editor, choose **Change** to explore Classic, Porcelain, and Postage stickers, or **Upload** a PNG, JPEG, or WebP image up to 8 MB and 16 megapixels. JotElm saves a 96 × 96 copy.

A completed check-in cannot move into the future or replace another completion. JotElm blocks a move if both dates have entries. Deleting an occurrence also deletes its entry after confirmation. Linked notes and image files stay in the vault.

</details>

## Items

Click **+** in **Items**. Choose **Long-term** for an ongoing project or **Short-term** for a goal with a deadline. Existing notes with `type: project` still work. Here’s how `City Photobook.md` could begin.

```yaml
---
type: item
group: long
status: in progress
next: Choose 12 photos for the first layout
---
```

![City Photobook in the project workspace, with a next step, progress timeline, and related material.](./images/projects-en.png)

- Add `[[City Photobook]]` to `Shot list.md`. The note appears under **Related material** alongside linked questions, open tasks, and attachments.
- Choose **Log progress** to append a dated entry under `## Progress and decisions` in the project note. Use the pencil to set your next step.
- **Resume item** returns to your saved line in the last note you opened from the workspace. If this device has no saved position, JotElm opens the latest update or the project note.

Select any number of labels in the item editor, or leave them blank. Use **Manage labels** to rename, recolor, reorder or remove them, and to pick icons. Click a label under the item title to filter the list. Search also matches names, folders and next steps.

## Notes

**Remember the date?** Click a green square on the **Notes** heatmap, then a title to open the original note.

**Remember the folder?** Click it in the file explorer. Search titles, text, or tags in the middle pane without leaving your note. Choose **Cards** for previews or **Compact** for more titles.

To hide the middle pane, turn off **Settings → JotElm → Enable folder note list**. Run **Add a quick note** to save an entry in a daily note for today or a past date.

![Sample note report with a creation heatmap, monthly growth, and word counts by folder.](./images/notes-en.png)

<details>
<summary>How the report counts notes and words</summary>

JotElm counts Markdown notes outside attachment folders. It checks the `created` or `date` property first, then the filename for daily notes, then the file’s creation time. Word counts use the current text, so edits update the total for the original creation date.

**Word distribution** groups notes by top-level folder. Choose **Parent folder** to separate subfolders, or **By type** to use the `type` property and fall back to the top-level folder. Groups follow folder moves and renames.

</details>

For editing shortcuts, run **Customize formatting toolbar and More menu**. Reorder buttons, pin Obsidian commands, or hide the toolbar in **Settings → JotElm**.

## Data and backups

JotElm sends no telemetry. Include the hidden `.obsidian` folder in vault backups.

| What you save | Where it lives |
| --- | --- |
| Project steps and progress | The project’s Markdown file. |
| Item labels | Notes store stable keys in `itemLabels` or `事项标签`. Label names, icons, colors and order live in the plugin’s `data.json`. Renaming or deleting a label updates JotElm without rewriting notes or changing Obsidian’s `tags`. |
| Daily summaries | `Journal/YYYY-MM-DD.md` or `日记/YYYY-MM-DD.md` when you choose **Write to daily note**. Writing again updates that day’s summary. |
| Goals, schedules, check-ins, and sticker entries | `.obsidian/plugins/roadmap-journal/data.json`. Entry text, linked file paths, and custom sticker thumbnails are stored **unencrypted**. |
| Photos added to entries | New images go to the vault’s attachment location. Existing notes and images are linked in place. |
| Language, toolbar layout, and resume positions | Obsidian’s local storage for this vault on this device. Positions include file paths and line numbers. |

Optional templates go in `Templates/Journal template.md` and `Templates/Project template.md`. JotElm also recognizes `模板/日记模板.md` and `模板/项目模板.md`.

## Folder protection

Right-click a folder to choose a protection mode.

- **Set access password** deters casual browsing on this device. Files remain readable through other apps, Obsidian search, and other plugins.
- **Encrypt folder** is experimental. It encrypts files and attachments that Obsidian recognizes in that folder and its subfolders, in place. File names and folder structure remain visible.

> [!WARNING]
> Test encryption, editing, locking, and decryption in a spare vault first. Back up the folder separately and pause sync before conversion. Keep your password and `JotElm.folderkey`. Losing either can prevent recovery. Back up again after a password change. Before disabling or uninstalling JotElm, choose **Remove encryption permanently** for every encrypted folder.

Encryption wraps some Obsidian Vault methods. Other plugins may read unlocked content. Hidden files, attachments outside the folder, caches, old versions, and sync history remain outside its scope. Files added by other apps can remain unencrypted until the next unlock.

Do not edit encrypted files directly. If conversion stops, keep the key and all temporary files, then unlock again to check recovery. You can still open legacy `.jotelm` spaces.

## Support

[Report a bug](https://github.com/ShaneYa0/JotElm/issues) with your Obsidian and JotElm versions, steps to reproduce it, and a small example free of private notes and credentials.

Obsidian loads `main.js` directly. No build step is required. Run `node --check main.js` to check syntax.

[MIT](./LICENSE) © ShaneYa0

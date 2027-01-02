# Keyboard Shortcuts

This guide lists the keyboard shortcuts in Nexus, grouped by where they work. Every entry is read from the code that handles the key, not from a tooltip. The source files are listed in [Where the handlers are](#where-the-handlers-are).

## How to read the tables

- On macOS, `Cmd` is Command (⌘), `Option` is Option (⌥), and `Ctrl` is Control (⌃).
- `Up`, `Down`, `Left`, and `Right` are the arrow keys. `[`, `]`, `/`, and `\` are the keys of a US keyboard, other layouts can differ.
- `X` / `Y` means that `X` does the first action and `Y` the second.
- **Focus** says where the keyboard focus has to be. **Page** means anywhere except the code editor, the terminal, and text fields.

The **Page** shortcuts and the ones that move file tabs accept both `Ctrl` and `Cmd` on every system. The editor follows the system: `Cmd` on macOS, `Ctrl` everywhere else.

### Keys the browser keeps

Browsers reserve some combinations, and a page cannot change that. Nexus has a handler for these two, but in a normal browser window it often never gets the key:

- `Ctrl+W` or `Cmd+W`: Chrome, Edge, and Firefox close the browser tab.
- `Ctrl+Shift+N` or `Cmd+Shift+N`: Chrome and Edge open an Incognito or InPrivate window. Firefox passes the key on.

Chrome and Edge do not reserve them in an app window, for example after installing Nexus as an app.

## Projects page

The first three need the focus on the page and do nothing while a dialog is open.

| Action | Windows and Linux | macOS |
| :--- | :--- | :--- |
| Create a project | `Ctrl+J` | `Cmd+J` |
| Import a GitHub repository | `Ctrl+I` | `Cmd+I` |
| Search all projects | `Ctrl+K` | `Cmd+K` |
| Create the project from the text in the dialog | `Enter` | `Enter` |
| Start a new line in that text | `Shift+Enter` | `Shift+Enter` |

## Workbench and navigation

| Action | Windows and Linux | macOS | Focus |
| :--- | :--- | :--- | :--- |
| Open Quick Open | `Ctrl+P` | `Cmd+P` | Page, no dialog open |
| Close the active file tab ([browser key](#keys-the-browser-keeps)) | `Ctrl+W` | `Cmd+W` | Page |
| Go to the next / previous file tab | `Right` / `Left` | `Right` / `Left` | File tab |
| Go to the first / last file tab | `Home` / `End` | `Home` / `End` | File tab |
| Show the focused file tab | `Enter` or `Space` | `Enter` or `Space` | File tab |
| Move the file tab to the left / right | `Ctrl+Shift+Left` / `Ctrl+Shift+Right` | `Cmd+Shift+Left` / `Cmd+Shift+Right` | File tab |
| Go to the other view | Any arrow key | Any arrow key | **Code** or **Preview** tab |
| Show the focused view | `Enter` or `Space` | `Enter` or `Space` | **Code** or **Preview** tab |
| Open the file, or expand and collapse the folder | `Enter` or `Space` | `Enter` or `Space` | Row in the file explorer |
| Rename the file or folder | `F2` | `F2` | Row in the file explorer |
| Save / discard the name of a file, folder, or project | `Enter` / `Esc` | `Enter` / `Esc` | Name field |
| Make the conversation sidebar wider / narrower | `Right` / `Left`, with `Shift` in larger steps | `Right` / `Left`, with `Shift` in larger steps | Divider next to the sidebar |
| Make it as wide / narrow as possible | `End` / `Home` | `End` / `Home` | Divider next to the sidebar |

### Search dialogs

Project search, Quick Open, and **Past conversations** use the same keys.

| Action | Windows and Linux | macOS |
| :--- | :--- | :--- |
| Go to the next / previous entry | `Down` / `Up` or `Ctrl+J` / `Ctrl+K` | `Down` / `Up` or `Ctrl+J` / `Ctrl+K` |
| Go to the first / last entry | `Home` / `End` | `Home` / `End` |
| Open the selected entry | `Enter` | `Enter` |
| Close the dialog | `Esc` | `Esc` |

In the Quick Open field, start with `@`, `?`, or `text:` to search inside the files instead of their names.

## Editor

These need the cursor in the code editor. Everything except saving comes from CodeMirror.

| Action | Windows and Linux | macOS |
| :--- | :--- | :--- |
| Save the file now | `Ctrl+S` | `Cmd+S` |
| Undo | `Ctrl+Z` | `Cmd+Z` |
| Redo | `Ctrl+Y`, on Linux also `Ctrl+Shift+Z` | `Cmd+Shift+Z` |
| Find and replace | `Ctrl+F` | `Cmd+F` |
| Go to the next / previous match | `F3` / `Shift+F3` or `Ctrl+G` / `Ctrl+Shift+G` | `F3` / `Shift+F3` or `Cmd+G` / `Cmd+Shift+G` |
| Go to a line | `Ctrl+Alt+G` | `Cmd+Option+G` |
| Go to the matching bracket | `Ctrl+Shift+\` | `Cmd+Shift+\` |
| Also select the next occurrence of the selection | `Ctrl+D` | `Cmd+D` |
| Select every occurrence of the selection | `Ctrl+Shift+L` | `Cmd+Shift+L` |
| Add a cursor above / below | `Ctrl+Alt+Up` / `Ctrl+Alt+Down` | `Cmd+Option+Up` / `Cmd+Option+Down` |
| Select the line | `Alt+L` | `Ctrl+L` |
| Select the surrounding expression | `Ctrl+I` | `Cmd+I` |
| Turn a line comment on or off | `Ctrl+/` | `Cmd+/` |
| Turn a block comment on or off | `Shift+Alt+A` | None, see below |
| Move the line up / down | `Alt+Up` / `Alt+Down` | `Option+Up` / `Option+Down` |
| Copy the line up / down | `Shift+Alt+Up` / `Shift+Alt+Down` | `Shift+Option+Up` / `Shift+Option+Down` |
| Insert an empty line below | `Ctrl+Enter` | `Cmd+Enter` |
| Delete the line | `Ctrl+Shift+K` | `Cmd+Shift+K` |
| Indent / unindent | `Tab` / `Shift+Tab` or `Ctrl+]` / `Ctrl+[` | `Tab` / `Shift+Tab` or `Cmd+]` / `Cmd+[` |
| Fold / unfold | `Ctrl+Shift+[` / `Ctrl+Shift+]` | `Cmd+Option+[` / `Cmd+Option+]` |
| Fold / unfold everything | `Ctrl+Alt+[` / `Ctrl+Alt+]` | `Ctrl+Option+[` / `Ctrl+Option+]` |
| Open the completion list | `Ctrl+Space` | `Ctrl+Space` |
| Choose, accept, or close a completion | `Down` / `Up`, `Enter`, `Esc` | `Down` / `Up`, `Enter`, `Esc` |
| Leave the editor with the keyboard | `Esc`, then `Tab` within 2 seconds | `Esc`, then `Tab` within 2 seconds |
| Let `Tab` move the focus instead of indenting, on or off | `Ctrl+M` | None, see below |

In the search field, `Enter` and `Shift+Enter` go to the next and previous match, and `Esc` closes the search. With the mouse, `Ctrl+Click` (`Cmd+Click` on macOS) adds a cursor, and dragging with `Alt` (`Option`) held down selects a column.

CodeMirror has macOS bindings for block comments and for the `Tab` mode too, but both are `Shift+Option` and a letter. That types a special character on most macOS keyboard layouts, and CodeMirror leaves such keys alone.

Keys for moving, selecting, and deleting by word, line, or page are in the CodeMirror reference: [default](https://codemirror.net/docs/ref/#commands.defaultKeymap), [history](https://codemirror.net/docs/ref/#commands.historyKeymap), [search](https://codemirror.net/docs/ref/#search.searchKeymap), [folding](https://codemirror.net/docs/ref/#language.foldKeymap), and [completion](https://codemirror.net/docs/ref/#autocomplete.completionKeymap).

## Quick Edit and suggestions

| Action | Windows and Linux | macOS | Focus |
| :--- | :--- | :--- | :--- |
| Open Quick Edit for the selected code | `Ctrl+K` | `Cmd+K` | Editor, with code selected |
| Send the instruction | `Enter` | `Enter` | Quick Edit field |
| Accept the gray suggestion | `Tab` | `Tab` | Editor, while a suggestion is visible |

Without a visible suggestion, `Tab` indents.

## Conversations

| Action | Windows and Linux | macOS | Focus |
| :--- | :--- | :--- | :--- |
| Start a new conversation ([browser key](#keys-the-browser-keeps)) | `Ctrl+Shift+N` | `Cmd+Shift+N` | Page |
| Send the message | `Enter` | `Enter` | Message field |
| Start a new line | `Shift+Enter` | `Shift+Enter` | Message field |
| Save a new title | `Enter` | `Enter` | Title field in **Past conversations** |

## Preview and terminal

| Action | Windows and Linux | macOS | Focus |
| :--- | :--- | :--- | :--- |
| Make the preview taller / shorter | `Down` / `Up` | `Down` / `Up` | Divider above the terminal |
| Make it as tall / short as possible | `End` / `Home` | `End` / `Home` | Divider above the terminal |
| Stop the running command | `Ctrl+C` | `Ctrl+C` | Terminal |
| Copy the selected text | `Ctrl+Insert` | `Cmd+C` | Terminal |
| Paste | `Ctrl+Shift+V` or `Shift+Insert` | `Cmd+V` | Terminal |
| Select everything | None | `Cmd+A` | Terminal |
| Scroll up / down by a page | `Shift+PageUp` / `Shift+PageDown` | `Shift+PageUp` / `Shift+PageDown` | Terminal |

Other keys, such as `Tab` or `Ctrl+P`, go to the shell. `Ctrl+C` stops the command even when text is selected, it does not copy. `Ctrl+V` goes to the shell too and does not paste.

## Where the handlers are

Please update this page together with the code. The keys are handled here:

| Shortcuts | Source |
| :--- | :--- |
| Projects page | [`projects-view.tsx`](../src/features/projects/components/projects-view.tsx) |
| Quick Open, **Code** and **Preview** tabs | [`project-id-view.tsx`](../src/features/projects/components/project-id-view.tsx) |
| File tabs | [`top-navigation.tsx`](../src/features/editor/components/top-navigation.tsx) |
| File explorer and project name | [`tree-item-wrapper.tsx`](../src/features/projects/components/file-explorer/tree-item-wrapper.tsx), [`create-input.tsx`](../src/features/projects/components/file-explorer/create-input.tsx), [`rename-input.tsx`](../src/features/projects/components/file-explorer/rename-input.tsx), [`navbar.tsx`](../src/features/projects/components/navbar.tsx) |
| Dividers | [`use-accessible-allotment.ts`](../src/features/projects/hooks/use-accessible-allotment.ts), [`preview-view.tsx`](../src/features/projects/components/preview-view.tsx) (`react-resizable-panels`) |
| Search dialogs | [`command.tsx`](../src/components/ui/command.tsx) (`cmdk`), [`dialog.tsx`](../src/components/ui/dialog.tsx) (Radix UI) |
| Editor | [`code-editor.tsx`](../src/features/editor/components/code-editor.tsx), [`custom-setup.ts`](../src/features/editor/extensions/custom-setup.ts) (CodeMirror keymaps) |
| Quick Edit and suggestions | [`quick-edit/index.ts`](../src/features/editor/extensions/quick-edit/index.ts), [`suggestion/index.ts`](../src/features/editor/extensions/suggestion/index.ts) |
| Conversations | [`conversation-sidebar.tsx`](../src/features/conversations/components/conversation-sidebar.tsx), [`past-conversations-dialog.tsx`](../src/features/conversations/components/past-conversations-dialog.tsx), [`prompt-input.tsx`](../src/components/ai-elements/prompt-input.tsx) |
| Terminal | [`preview-terminal.tsx`](../src/features/preview/components/preview-terminal.tsx) (`xterm.js`) |

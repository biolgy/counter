/**
 * Native OS multi-directory chooser for Counter desktop deployments.
 * - macOS: `osascript -l JavaScript` running `NSOpenPanel` with `allowsMultipleSelection = true`
 *   and a standard Edit menu so Cmd+C/V/A and Go-to-Folder work normally.
 * - Linux: `zenity --file-selection --directory --multiple`, falling back to `kdialog`.
 * - Other platforms: optional single-pick fallback (e.g. `ctx.directoryPicker.pick`).
 * Never invokes a shell.
 * @module @deepseek-ai/dsh-web-app/counter-native-picker
 */

import { execFile } from 'node:child_process'

const DIALOG_TITLE = 'Select Folders to Mount'

const MAC_MULTI_PANEL = `
ObjC.import('AppKit');
function run(argv) {
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var mainMenu = $.NSMenu.alloc.init;
  mainMenu.addItem($.NSMenuItem.alloc.init);
  var editMenu = $.NSMenu.alloc.initWithTitle('Edit');
  var editItem = $.NSMenuItem.alloc.init;
  editItem.submenu = editMenu;
  mainMenu.addItem(editItem);
  editMenu.addItemWithTitleActionKeyEquivalent('Undo', 'undo:', 'z');
  editMenu.addItemWithTitleActionKeyEquivalent('Redo', 'redo:', 'Z');
  editMenu.addItemWithTitleActionKeyEquivalent('Cut', 'cut:', 'x');
  editMenu.addItemWithTitleActionKeyEquivalent('Copy', 'copy:', 'c');
  editMenu.addItemWithTitleActionKeyEquivalent('Paste', 'paste:', 'v');
  editMenu.addItemWithTitleActionKeyEquivalent('Select All', 'selectAll:', 'a');
  app.mainMenu = mainMenu;
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = false;
  panel.canChooseDirectories = true;
  panel.canCreateDirectories = true;
  panel.allowsMultipleSelection = true;
  panel.message = argv[0];
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function() {
    app.activateIgnoringOtherApps(true);
  });
  if (panel.runModal !== $.NSModalResponseOK) return '[]';
  var urls = panel.URLs;
  var out = [];
  for (var i = 0; i < urls.count; i++) {
    out.push(ObjC.unwrap(urls.objectAtIndex(i).path));
  }
  return JSON.stringify(out);
}`

/** Runner signature for deterministic unit tests. */
export type NativePickerRunner = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<{ readonly stdout: string }>

export interface NativeMultiPickerOptions {
  readonly platform?: NodeJS.Platform
  readonly title?: string
  readonly run?: NativePickerRunner
  readonly fallbackSinglePick?: () => Promise<string | null>
}

function defaultRun(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', windowsHide: true, ...signal === undefined ? {} : { signal } },
      (error, stdout) => {
        if (error !== null) {
          const err = Object.assign(
            new Error(error.message),
            error.code === undefined ? {} : { code: error.code },
          )
          reject(err)
          return
        }
        resolve({ stdout })
      },
    )
  })
}

function errorCode(error: unknown): string | number | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' || typeof code === 'number' ? code : undefined
}

function normalizePaths(candidates: readonly unknown[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of candidates) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * Open the OS native multi-directory picker and return unique absolute directory paths.
 * Returns `[]` when the user cancels the dialog.
 */
export async function pickNativeDirectories(
  signal?: AbortSignal,
  options: NativeMultiPickerOptions = {},
): Promise<readonly string[]> {
  const platform = options.platform ?? process.platform
  const title = options.title ?? DIALOG_TITLE
  const run = options.run ?? defaultRun

  if (platform === 'darwin') {
    const result = await run('osascript', ['-l', 'JavaScript', '-e', MAC_MULTI_PANEL, title], signal)
    const trimmed = result.stdout.trim()
    if (trimmed === '') return []
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return Array.isArray(parsed) ? normalizePaths(parsed) : []
    } catch {
      return normalizePaths(trimmed.split(/\r?\n/u))
    }
  }

  if (platform === 'linux') {
    try {
      const result = await run(
        'zenity',
        ['--file-selection', '--directory', '--multiple', '--separator=\n', `--title=${title}`],
        signal,
      )
      return normalizePaths(result.stdout.split(/\r?\n/u))
    } catch (error) {
      if (signal?.aborted === true) throw error
      if (errorCode(error) === 1) return []
      if (errorCode(error) !== 'ENOENT') throw error
    }

    try {
      const result = await run('kdialog', ['--getexistingdirectory', '.', '--title', title], signal)
      return normalizePaths(result.stdout.split(/\r?\n/u))
    } catch (error) {
      if (errorCode(error) === 'ABORT_ERR') throw error
      if (errorCode(error) === 1) return []
      if (errorCode(error) !== 'ENOENT') throw error
      throw new Error('No supported native directory picker found (install zenity or kdialog).')
    }
  }

  if (options.fallbackSinglePick !== undefined) {
    const picked = await options.fallbackSinglePick()
    return picked === null ? [] : normalizePaths([picked])
  }

  throw new Error(`Native multi-directory picker is unsupported on ${platform}.`)
}

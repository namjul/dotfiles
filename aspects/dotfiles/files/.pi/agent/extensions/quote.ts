import { execFile, spawn } from 'node:child_process'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { getNativeClipboard } from '@earendil-works/pi-tui'

export type QuoteSource = 'argument' | 'selection' | 'clipboard'
export type QuoteResult = { text: string; source: QuoteSource }

// Linux exposes no metadata that separates a live selection from one made an
// hour ago, so freshness is tracked by comparing against the last lookup.
let seenClipboard: string | undefined
let seenSelection: string | undefined
let lastQuoted = ''

function readClipboardCommand(command: string, args: ReadonlyArray<string>): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, [...args], { encoding: 'utf8' }, (error, stdout) => {
      resolve(error ? '' : stdout)
    })
  })
}

async function readClipboard(): Promise<string> {
  // DISPLAY is set under XWayland, so the native helper reads the X11 selection.
  // tmux `clip` and Pi both write with wl-copy. That X11 read is empty, and an
  // empty string is still a result, so it used to hide the Wayland clipboard.
  if (process.env.WAYLAND_DISPLAY) {
    const text = await readClipboardCommand('wl-paste', ['--no-newline', '--type', 'text'])
    if (text) return text
  }

  const native = getNativeClipboard()
  if (native) {
    try {
      const text = await native.getText()
      if (text) return text
    } catch {
      // Fall back to platform clipboard commands.
    }
  }

  const commands: Array<[string, string[]]> = [
    ['pbpaste', []],
    ['wl-paste', ['--no-newline', '--type', 'text']],
    ['xclip', ['-selection', 'clipboard', '-out']],
    ['xsel', ['--clipboard', '--output']],
    ['powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']]
  ]

  for (const [command, args] of commands) {
    const text = await readClipboardCommand(command, args)
    if (text) return text
  }

  return ''
}

async function readPrimarySelection(): Promise<string> {
  if (process.env.WAYLAND_DISPLAY) {
    const text = await readClipboardCommand('wl-paste', ['--primary', '--no-newline', '--type', 'text'])
    if (text) return text
  }

  const commands: Array<[string, string[]]> = [
    ['xclip', ['-selection', 'primary', '-out']],
    ['xsel', ['--primary', '--output']]
  ]

  for (const [command, args] of commands) {
    const text = await readClipboardCommand(command, args)
    if (text) return text
  }

  return ''
}

function clearPrimarySelection(): boolean {
  if (!process.env.WAYLAND_DISPLAY) return false
  try {
    const child = spawn('wl-copy', ['--primary', '--clear'], {
      detached: true,
      stdio: 'ignore'
    })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

type LiveSelectionReader = {
  getActiveSelectionText?: () => string | undefined
}

/**
 * Fullscreen Pi keeps the drag highlight on the alt-screen and copies it
 * asynchronously. The clipboard is often still empty when the shortcut runs.
 * Reading the highlight is synchronous and does not show a dialog: done()
 * runs before the overlay is mounted.
 */
async function readLiveTuiSelection(ctx: ExtensionContext): Promise<QuoteResult | undefined> {
  if (!ctx.hasUI || ctx.mode !== 'tui') return

  try {
    const text = await ctx.ui.custom<string | undefined>((tui, _theme, _kb, done) => {
      const read = (tui as LiveSelectionReader).getActiveSelectionText?.()
      done(typeof read === 'string' ? read : undefined)
      return { render: () => [], invalidate: () => {} }
    }, { overlay: true })
    const trimmed = text?.trim()
    return trimmed ? { text: trimmed, source: 'selection' } : undefined
  } catch {
    return
  }
}

function remember(result: QuoteResult | undefined): QuoteResult | undefined {
  if (result) lastQuoted = result.text
  return result
}

/**
 * Selection outranks clipboard (matching the original quote extension). On
 * Wayland, PRIMARY is cleared after reading (same pattern as bin/writing-tool)
 * so the next lookup falls through to clipboard and re-selecting the same text
 * still counts as new.
 * ponytail: no watch timestamps; an unquoted PRIMARY highlight made after
 * startup can still beat a later copy-without-selecting (e.g. a "Copy link"
 * button). Add wl-paste --watch only if that comes up.
 */
async function readQuoteSource(ctx: ExtensionContext): Promise<QuoteResult | undefined> {
  const live = await readLiveTuiSelection(ctx)
  const [clipboardRaw, selectionRaw] = await Promise.all([
    readClipboard(),
    readPrimarySelection()
  ])
  const clipboard = clipboardRaw.trim()
  const selection = selectionRaw.trim()
  const clipboardCopied = seenClipboard !== undefined && clipboard !== seenClipboard
  const selectionChanged = seenSelection !== undefined && selection !== '' && selection !== seenSelection

  seenClipboard = clipboard
  seenSelection = selection

  if (live && live.text !== lastQuoted) return remember(live)

  if (selectionChanged) {
    if (clearPrimarySelection()) seenSelection = ''
    return remember({ text: selection, source: 'selection' })
  }

  if (clipboard && clipboardCopied && clipboard !== lastQuoted) {
    return remember({ text: clipboard, source: 'clipboard' })
  }
}

export function formatQuote(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n')
}

export function appendQuote(current: string, quoted: string): string {
  const separator = current.trim().length === 0 ? '' : current.endsWith('\n') ? '\n' : '\n\n'
  return `${current}${separator}${quoted}\n\n`
}

function insertQuote(ctx: ExtensionContext, result: QuoteResult | undefined): void {
  const quoted = result ? formatQuote(result.text) : ''
  if (!result || !quoted) {
    ctx.ui.notify('No new selection or copied text', 'warning')
    return
  }

  ctx.ui.setEditorText(appendQuote(ctx.ui.getEditorText(), quoted))
}

export default function quoteExtension(pi: ExtensionAPI) {
  pi.registerCommand('quote', {
    description: 'Insert selected/copied text as email-style quote',
    async handler(args, ctx) {
      const text = args.trim()
      insertQuote(ctx, text ? { text, source: 'argument' } : await readQuoteSource(ctx))
    }
  })

  // Prime clipboard and PRIMARY in the background once a UI session starts so
  // pre-session state cannot trigger on first use without blocking startup.
  pi.on('session_start', (_event, ctx) => {
    if (!ctx.hasUI) return
    if (seenClipboard === undefined) {
      void readClipboard().then((text) => {
        seenClipboard ??= text.trim()
      })
    }
    if (seenSelection === undefined) {
      void readPrimarySelection().then((text) => {
        seenSelection ??= text.trim()
      })
    }
  })

  pi.registerShortcut('alt+q', {
    description: 'Quote current selection into editor',
    async handler(ctx) {
      if (!ctx.hasUI) return
      insertQuote(ctx, await readQuoteSource(ctx))
    }
  })
}

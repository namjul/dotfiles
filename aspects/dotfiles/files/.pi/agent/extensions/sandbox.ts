import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI): void {
  pi.on('session_start', (_event, ctx) => {
    const profile = process.env['SANDBOX_PROFILE'];
    const label = profile ? `Sandbox ✔ ${profile}` : 'Sandbox ✔';
    ctx.ui.setStatus(
      'sandbox',
      process.env['IN_SANDBOX'] ? ctx.ui.theme.fg('dim', label) : undefined
    );
  })
}

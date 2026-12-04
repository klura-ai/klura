import { registerInterruptionHandler } from '../../interruptions';
import { getViewerOpener } from '../../interruptions/default-handlers';

// Keep the registered name for existing callers. An interruption result is visible
// to the agent. Account sign-in belongs in the existing session or its saved login.
registerInterruptionHandler({
  name: 'credential-autofill',
  description:
    'Open the current session in the viewer for the user to sign in when a login form or account wall is visible. For automated sign-in with a configured vault, use the platform’s existing login capability with its secret reference.',
  async handle(event, session) {
    const prompt = 'Sign in to the selected account, then click Done.';
    const openViewer = getViewerOpener();
    if (!openViewer) return { status: 'handover', target: 'viewer', prompt };
    const { viewerUrl } = await openViewer(event.session_id, session, { prompt });
    return { status: 'handover', target: 'viewer', prompt, viewer_url: viewerUrl };
  },
});

/**
 * Model profiles on the board's side (T-081): GET /api/profiles when the settings window opens and when the chat's
 * model menu first needs them; each change answers with the whole list. The list lives in the store: the settings rows
 * and the model menu of every chat field read it.
 */
import type { ProfileSave } from '@shared/api';
import { ApiError, rest } from './api';
import { setState } from './store';

let inflight: Promise<void> | null = null;

/** Reads the list once per call in flight; a server older than the profiles (404) has none; down — the last list stays. */
export function loadProfiles(): Promise<void> {
  inflight ??= rest
    .profiles()
    .then((r) => setState({ profiles: r }))
    .catch((e) => {
      if (e instanceof ApiError && e.status === 404) setState({ profiles: { profiles: [], dir: '' } });
    })
    .finally(() => (inflight = null));
  return inflight;
}

/** The server's words; a board newer than its server (only dist/ui was swapped) says so. */
function why(e: unknown, old: boolean): string {
  if (old && e instanceof ApiError && e.status === 404) return 'Сервер старой версии не знает профилей → перезапусти QED.';
  return (e as Error).message;
}

/** Saves a new profile (`id` null) or the change of one; '' — saved, otherwise why not. */
export async function saveProfile(id: string | null, save: ProfileSave): Promise<string> {
  try {
    setState({ profiles: await (id ? rest.updateProfile(id, save) : rest.createProfile(save)) });
    return '';
  } catch (e) {
    return why(e, !id);
  }
}

export async function removeProfile(id: string): Promise<string> {
  try {
    setState({ profiles: await rest.deleteProfile(id) });
    return '';
  } catch (e) {
    return why(e, false);
  }
}

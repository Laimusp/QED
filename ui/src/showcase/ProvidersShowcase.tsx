/**
 * «Провайдеры моделей» in the showcase (T-134, ui/design/providers.md): the section closed, OpenRouter open (its models: by
 * hand, from the documentation, a failed check), ProxyAPI open while its documentation is parsed, and the profiles with a
 * provider's model; DeepSeek open with what «Пояснить нейронке» set (T-143) and the network's runs under the providers.
 * The rows read the store, so the samples go into it; a button that asks the server gets no answer here.
 */
import { ProfilesSettings } from '../components/ProfilesSettings';
import { ProvidersSettings } from '../components/ProvidersSettings';
import { SettingsView, type SettingsSection } from '../components/Settings';
import { getState, setState } from '../store';
import { AI_SETUPS, DOCS_RUNNING, PROVIDER_PROFILE, PROVIDER_SAMPLES } from './providerSamples';

setState({
  providers: PROVIDER_SAMPLES,
  providerRuntime: PROVIDER_SAMPLES.runtime ?? {},
  docsJobs: { [DOCS_RUNNING.provider]: DOCS_RUNNING },
  aiSetups: AI_SETUPS,
  profiles: { dir: 'C:\\Users\\dev\\.qed\\profiles', profiles: [...(getState().profiles?.profiles ?? []).filter((p) => p.id !== PROVIDER_PROFILE.id), PROVIDER_PROFILE] },
});

const section = (id: string, open: string | null = null): SettingsSection[] => [{ id, Body: () => <ProvidersSettings open={open} />, bare: true }];
const PROFILES: SettingsSection[] = [{ id: 'profiles', title: 'Профили', Body: ProfilesSettings }];

export function ProvidersSheet() {
  return (
    <div className="sc-floating">
      <div className="sc-modal">
        <SettingsView sections={section('closed')} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={section('openrouter', 'or7k2m9q')} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={section('proxyapi', 'px4h6j2k')} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={section('deepseek', 'ds3n8x1v')} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={section('ollama', 'ol6c1d9e')} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={PROFILES} />
      </div>
    </div>
  );
}

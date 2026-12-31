/** Separate Vite entry (ui/showcase.html): the same tokens/app styles as the app + the sheet layout. `?chat=<scenario>` —
 *  one session of the chat the whole page (ui/design/chat.md), with the phone's styles as the app adds them (boot.ts). */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/tokens.css';
import '../styles/app.css';
import '../styles/settings.css';
import '../styles/chat.css';
import '../styles/mobile.css';
import './showcase.css';
import { ChatScenario } from './ChatShowcase';
import { Showcase } from './Showcase';

const chat = new URLSearchParams(location.search).get('chat');

createRoot(document.getElementById('root')!).render(<StrictMode>{chat !== null ? <ChatScenario name={chat} /> : <Showcase />}</StrictMode>);

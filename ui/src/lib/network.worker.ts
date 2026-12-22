import { arrange } from './network';

self.onmessage = ({ data }: MessageEvent<string>) => self.postMessage(arrange(data));

import type { StageProps } from './stage';
import { MediaPlayer } from './MediaPlayer';

export default function AudioStage(props: StageProps) {
  return <MediaPlayer {...props} video={false} />;
}

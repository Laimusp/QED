import type { StageProps } from './stage';
import { MediaPlayer } from './MediaPlayer';

export default function VideoStage(props: StageProps) {
  return <MediaPlayer {...props} video />;
}

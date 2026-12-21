import { createInterface } from 'node:readline';
import { ValidationFailure } from '../../cli.js';

export function refuse(message: string): never {
  throw new ValidationFailure([message]);
}

/** A single iterator keeps pasted answers in order and treats EOF as cancellation. */
export function terminal() {
  const lines = createInterface({ input: process.stdin, output: process.stdout, crlfDelay: Infinity });
  lines.once('SIGINT', () => lines.close());
  const answers = lines[Symbol.asyncIterator]();
  return {
    close: () => lines.close(),
    async ask(text: string): Promise<string> {
      process.stdout.write(text + ' ');
      const line = await answers.next();
      if (line.done) refuse('Ввод прерван, настройки не записаны → запусти qed setup ещё раз');
      return line.value.trim();
    },
  };
}

export class Questions {
  constructor(
    readonly ask: ((text: string) => Promise<string>) | undefined,
    readonly say: (text: string) => void,
  ) {}

  async text(title: string, given: string | undefined, initial = ''): Promise<string> {
    if (given !== undefined) return given.trim();
    if (!this.ask) return initial;
    return (await this.ask(initial ? `${title} [${initial}]` : title)) || initial;
  }

  async choice<T extends string>(
    title: string, given: string | undefined, initial: T, keys: readonly T[], labels: Record<T, string>,
  ): Promise<T> {
    if (given !== undefined) {
      const match = keys.find((key) => key === given);
      return match ?? refuse(`${title} → выбери один из вариантов (${keys.join(', ')})`);
    }
    if (!this.ask) return initial;
    this.say(`\n${title}`);
    keys.forEach((key, index) => this.say(`  ${index + 1}. ${labels[key]}`));
    for (;;) {
      const answer = await this.ask(`Номер [${keys.indexOf(initial) + 1}]`);
      if (!answer) return initial;
      const selected = keys.find((key, index) => key === answer || answer === String(index + 1));
      if (selected) return selected;
      this.say(`Введи номер от 1 до ${keys.length}`);
    }
  }
}

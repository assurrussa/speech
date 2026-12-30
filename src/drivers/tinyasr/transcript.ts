export type Word = { text: string; join?: boolean }
type Update = { type: 'eou' } | { type: 'partial'; open: Word[]; tail: Word[] } | { type: 'commit' | 'replace'; words: Word[] }

export class Transcript {
  private words: Word[] = []
  private preview: Word[] = []

  reset() {
    this.words = []
    this.preview = []
  }

  consume(events: Update[]) {
    for (const event of events) {
      // End-of-utterance events only mark a pause and carry no words.
      if (event.type === 'partial') this.preview = [...event.open, ...event.tail]
      else if (event.type === 'commit' || event.type === 'replace') {
        if (event.type === 'replace') this.words = []
        this.words.push(...event.words)
        this.preview = []
      }
    }
  }

  text() {
    return [...this.words, ...this.preview].map((w, index) => (index && !w.join ? ' ' : '') + w.text).join('').trim()
  }
}

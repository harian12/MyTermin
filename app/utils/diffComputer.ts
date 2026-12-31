import type * as monaco from 'monaco-editor'

export class LineRange {
  startLineNumber: number
  endLineNumberExclusive: number

  constructor(startLineNumber: number, endLineNumberExclusive: number) {
    this.startLineNumber = startLineNumber
    this.endLineNumberExclusive = endLineNumberExclusive
  }

  get isEmpty(): boolean {
    return this.startLineNumber === this.endLineNumberExclusive
  }

  get length(): number {
    return this.endLineNumberExclusive - this.startLineNumber
  }

  contains(lineNumber: number): boolean {
    return this.startLineNumber <= lineNumber && lineNumber < this.endLineNumberExclusive
  }

  delta(offset: number): LineRange {
    return new LineRange(this.startLineNumber + offset, this.endLineNumberExclusive + offset)
  }

  join(other: LineRange): LineRange {
    return new LineRange(
      Math.min(this.startLineNumber, other.startLineNumber),
      Math.max(this.endLineNumberExclusive, other.endLineNumberExclusive)
    )
  }

  toString(): string {
    return `[${this.startLineNumber},${this.endLineNumberExclusive})`
  }
}

export class RangeMapping {
  originalRange: monaco.Range
  modifiedRange: monaco.Range

  constructor(originalRange: monaco.Range, modifiedRange: monaco.Range) {
    this.originalRange = originalRange
    this.modifiedRange = modifiedRange
  }
}

export class DetailedLineRangeMapping {
  original: LineRange
  modified: LineRange
  innerChanges?: RangeMapping[]

  constructor(original: LineRange, modified: LineRange, innerChanges?: RangeMapping[]) {
    this.original = original
    this.modified = modified
    this.innerChanges = innerChanges
  }
}

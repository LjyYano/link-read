/** A translation catalog. Keys are the English source strings passed to tr(). */
export type Catalog = {
  /** The language's own name, shown in language pickers. */
  readonly name: string
  readonly messages: Readonly<Record<string, string>>
}

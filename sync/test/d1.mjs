// Just enough of Cloudflare's D1 API, over Node's own SQLite, for the tests to
// run the Worker's real SQL. D1 is SQLite underneath; `batch` is one
// transaction there and here.

import { DatabaseSync } from 'node:sqlite'

class Statement {
  constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params }
  bind(...params) { return new Statement(this.db, this.sql, params) }
  _run() {
    const st = this.db.prepare(this.sql)
    if (/^\s*(select|with)\b/i.test(this.sql)) return { results: st.all(...this.params), meta: { changes: 0 } }
    const info = st.run(...this.params)
    return { results: [], meta: { changes: Number(info.changes) } }
  }
  async first() { return this._run().results[0] ?? null }
  async all() { return this._run() }
  async run() { return this._run() }
}

export class FakeD1 {
  constructor() { this.db = new DatabaseSync(':memory:') }
  prepare(sql) { return new Statement(this.db, sql) }
  exec(sql) { this.db.exec(sql) }
  async batch(statements) {
    this.db.exec('BEGIN')
    try {
      const out = statements.map((s) => s._run())
      this.db.exec('COMMIT')
      return out
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
}

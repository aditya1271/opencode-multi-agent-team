import { appendFileSync, existsSync, readFileSync } from "node:fs"

/** One post on the team's shared board: numbered, public, addressed with @mentions. */
export interface Post {
  n: number
  from: string
  /** Task ids, milestone ids (a group) or "all". Empty: nobody is woken, the post is only visible. */
  to: string[]
  text: string
  time: number
}

const MENTION = /(?:^|[^\w@])@([A-Za-z0-9][A-Za-z0-9_-]*)/g

export const mentionsIn = (text: string): string[] => [...new Set([...text.matchAll(MENTION)].map((m) => m[1]))]

/**
 * The only way team members talk to each other (like Antigravity's swarm board): every post is public and in order,
 * and an @mention wakes the member. A member sees a post through its inbox once; the board keeps everything.
 */
export class Board {
  readonly posts: Post[] = []
  private cursors = new Map<string, number>()
  private waiters = new Set<() => void>()
  /** Called for every new post (the engine wakes its status watchers). */
  onPost?: (post: Post) => void

  constructor(readonly file?: string) {
    if (file && existsSync(file))
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          this.posts.push(JSON.parse(line) as Post)
        } catch {}
      }
  }

  /** `to` adds recipients to the @mentions found in the text. */
  post(from: string, text: string, to: string[] = []): Post {
    const clean = text.trim()
    const recipients = [...new Set([...mentionsIn(clean), ...to])].filter((r) => r !== from)
    const post: Post = { n: this.posts.length + 1, from, to: recipients, text: clean, time: Date.now() }
    this.posts.push(post)
    if (this.file)
      try {
        appendFileSync(this.file, JSON.stringify(post) + "\n")
      } catch {}
    for (const wake of [...this.waiters]) wake()
    this.onPost?.(post)
    return post
  }

  private addressed(post: Post, reader: string, groups: string[]) {
    return post.from !== reader && post.to.some((r) => r === "all" || r === reader || groups.includes(r))
  }

  /** New posts that mention the reader (or its groups), each delivered once. */
  unread(reader: string, groups: string[] = []): Post[] {
    const from = this.cursors.get(reader) ?? 0
    const out = this.posts.filter((p) => p.n > from && this.addressed(p, reader, groups))
    this.cursors.set(reader, this.posts.length)
    return out
  }

  peek(reader: string, groups: string[] = []): Post[] {
    const from = this.cursors.get(reader) ?? 0
    return this.posts.filter((p) => p.n > from && this.addressed(p, reader, groups))
  }

  /** Marks the reader as up to date without delivering anything (a worker that starts reads the board in its prompt). */
  catchUp(reader: string) {
    this.cursors.set(reader, this.posts.length)
  }

  /** Sleeps with no tokens until a post mentions the reader, the time runs out or the signal aborts. */
  async wait(reader: string, groups: string[], ms: number, signal?: AbortSignal): Promise<Post[]> {
    if (this.peek(reader, groups).length) return this.unread(reader, groups)
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(check)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      const check = () => {
        if (this.peek(reader, groups).length) done()
      }
      timer = setTimeout(done, ms)
      this.waiters.add(check)
      signal?.addEventListener("abort", done)
      if (signal?.aborted) done()
    })
    return this.unread(reader, groups)
  }

  recent(count: number): Post[] {
    return this.posts.slice(-count)
  }
}

export const formatPost = (p: Post) => `#${p.n} @${p.from}${p.to.length ? ` → ${p.to.map((r) => "@" + r).join(" ")}` : ""}: ${p.text}`

export const formatPosts = (posts: Post[]) => posts.map(formatPost).join("\n")

export interface AgentPixivSearchInput { readonly keyword: string; readonly searchType?: 'artworks' | 'artist'; readonly orderBy?: 'newest' | 'oldest' | 'popular' }
export interface AgentPixivSearchItem { readonly id: string; readonly title: string; readonly userName: string; readonly userId?: string; readonly pageCount: number; readonly xRestrict?: number; readonly bookmarkCount?: number; readonly thumbUrl?: string }
export interface AgentPixivSearchResult {
  readonly keyword: string
  readonly mode: 'artworks' | 'artist'
  readonly order: 'newest' | 'oldest' | 'popular'
  readonly orderSource: 'native' | 'ranking' | 'rerank'
  readonly total: number
  readonly artist?: { readonly userId: string; readonly userName: string }
  readonly items: readonly AgentPixivSearchItem[]
}

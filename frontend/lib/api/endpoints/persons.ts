export const personsEndpoints = {
  list: "/persons",
  search: "/persons/search",
  lookup: "/persons/lookup",
  bulk: "/persons/bulk",
  one: (id: string) => `/persons/${encodeURIComponent(id)}`,
  private: (id: string) => `/persons/${encodeURIComponent(id)}/private`,
  relationships: (id: string) => `/persons/${encodeURIComponent(id)}/relationships`,
  syncFamily: (id: string) => `/persons/${encodeURIComponent(id)}/sync-family`,
  children: (id: string) => `/persons/${encodeURIComponent(id)}/children`,
  spouse: (id: string) => `/persons/${encodeURIComponent(id)}/spouse`,
  avatar: (id: string) => `/persons/${encodeURIComponent(id)}/avatar`,
} as const;

export const relationshipsEndpoints = {
  list: "/relationships",
  one: (id: string) => `/relationships/${encodeURIComponent(id)}`,
} as const;

export const genealogyEndpoints = {
  graph: "/genealogy/graph",
} as const;

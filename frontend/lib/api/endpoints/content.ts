export const eventsEndpoints = {
  list: "/events",
  one: (id: string) => `/events/${encodeURIComponent(id)}`,
} as const;

export const publicEndpoints = {
  landing: "/public/landing",
  events: "/public/events",
} as const;

export const blogEndpoints = {
  list: "/blog",
  categories: "/blog/categories",
  tags: "/blog/tags",
  related: "/blog/related",
  bySlug: (slug: string) => `/blog/slug/${encodeURIComponent(slug)}`,
  views: (id: string) => `/blog/${encodeURIComponent(id)}/views`,
  adminList: "/blog/admin",
  adminOne: (id: string) => `/blog/admin/${encodeURIComponent(id)}`,
  create: "/blog",
  one: (id: string) => `/blog/${encodeURIComponent(id)}`,
} as const;

export const mediaEndpoints = {
  upload: "/media/upload",
} as const;

export const statsEndpoints = {
  family: "/stats/family",
  blog: "/stats/blog",
} as const;

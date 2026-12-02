import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import LandingHero from "@/components/LandingHero";
import { computeEvents } from "@/utils/eventHelpers";
import { getPublishedPosts } from "@/lib/api/blog";
import { publicEndpoints } from "@/lib/api/endpoints/content";
import { serverFetch } from "@/lib/api/server";
import { Solar } from "lunar-javascript";
import config from "./config";
import { unstable_rethrow } from "next/navigation";

const LANDING_EVENT_POOL_LIMIT = 30;
const LANDING_HIGHLIGHT_POST_LIMIT = 4;
const LANDING_MIN_FEATURED_TARGET = 3;

interface LandingHighlightPostRow {
  id: string;
  title: string;
  slug: string;
  excerpt: string | null;
  cover_image_url: string | null;
  is_featured: boolean;
  published_at: string | null;
}

function selectLandingHighlightPosts(posts: LandingHighlightPostRow[]) {
  const featuredPosts = posts.filter((post) => post.is_featured);

  if (featuredPosts.length >= LANDING_MIN_FEATURED_TARGET) {
    return featuredPosts.slice(0, LANDING_HIGHLIGHT_POST_LIMIT);
  }

  const nonFeaturedPosts = posts.filter((post) => !post.is_featured);
  return [...featuredPosts, ...nonFeaturedPosts].slice(
    0,
    LANDING_HIGHLIGHT_POST_LIMIT,
  );
}

const HOME_TITLE = "Gia phả Tộc Phạm Phú | Dòng họ Phạm Phú, Quảng Nam";
export const metadata: Metadata = {
  ...pageMetadata({
    title: HOME_TITLE,
    description:
      "Gia phả số hóa dòng họ Phạm Phú gốc Đông Bàn, Quảng Nam: phả hệ, tiểu sử tiền nhân, tư liệu và sự kiện của tộc.",
    path: "/",
  }),
  title: { absolute: HOME_TITLE },
};

export default async function HomePage() {
  // Anonymous public façade (published events + date columns of persons) and the public blog list.
  type LandingData = {
    persons: Parameters<typeof computeEvents>[0];
    customEvents: Parameters<typeof computeEvents>[1];
  };
  const [landing, blogPosts] = await Promise.all([
    serverFetch<LandingData>(publicEndpoints.landing).catch((error) => {
      unstable_rethrow(error);
      console.error("Failed to load landing data:", error);
      return { persons: [], customEvents: [] } as LandingData;
    }),
    getPublishedPosts(1, 50),
  ]);

  const persons = landing.persons ?? [];
  const customEvents = landing.customEvents ?? [];
  const publishedPosts = blogPosts.posts as LandingHighlightPostRow[];
  const highlightedPosts = selectLandingHighlightPosts(publishedPosts).map(
    (post) => ({
      id: post.id,
      title: post.title,
      slug: post.slug,
      excerpt: post.excerpt,
      coverImageUrl: post.cover_image_url,
      publishedAt: post.published_at,
      isFeatured: post.is_featured,
    }),
  );

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayLunar = Solar.fromYmd(
    today.getFullYear(),
    today.getMonth() + 1,
    today.getDate(),
  ).getLunar();
  const currentSolarMonth = today.getMonth();
  const currentSolarYear = today.getFullYear();
  const currentLunarMonth = Math.abs(todayLunar.getMonth());
  const currentLunarDay = todayLunar.getDay();

  const upcomingEvents = computeEvents(persons, customEvents)
    .filter((event) => {
      if (event.daysUntil < 0) return false;

      if (event.type === "death_anniversary") {
        return (
          event.originMonth === currentLunarMonth &&
          (event.originDay ?? 0) >= currentLunarDay
        );
      }

      return (
        event.nextOccurrence.getFullYear() === currentSolarYear &&
        event.nextOccurrence.getMonth() === currentSolarMonth
      );
    })
    .slice(0, LANDING_EVENT_POOL_LIMIT)
    .map(({ nextOccurrence, ...rest }) => ({
      ...rest,
      nextOccurrence: nextOccurrence.toISOString(),
    }));

  return (
    <div className="min-h-screen bg-rice-paper flex flex-col selection:bg-heritage-gold/30 selection:text-heritage-red relative overflow-hidden">
      <Header siteName={config.siteName} />

      <main className="flex-1 flex flex-col w-full">
        <LandingHero siteName={config.siteName} events={upcomingEvents} highlightedPosts={highlightedPosts} />
      </main>

      <Footer />
    </div>
  );
}

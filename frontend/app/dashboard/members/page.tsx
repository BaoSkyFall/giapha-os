import { DashboardProvider } from "@/components/DashboardContext";
import DashboardViews from "@/components/DashboardViews";
import MemberDetailModal from "@/components/MemberDetailModal";
import ViewToggle from "@/components/ViewToggle";
import { Person, Relationship } from "@/types";
import { genealogyEndpoints, personsEndpoints } from "@/lib/api/endpoints/persons";
import { serverFetch } from "@/lib/api/server";
import { getProfile } from "@/lib/auth/session";
import { normalizeForSearch } from "@/utils/textSearch";

type ViewMode = "list" | "tree" | "mindmap";
type ListFilterOption =
  | "all"
  | "male"
  | "female"
  | "in_law_female"
  | "in_law_male"
  | "deceased"
  | "first_child";
type ListSortOption =
  | "birth_asc"
  | "birth_desc"
  | "name_asc"
  | "name_desc"
  | "updated_desc"
  | "updated_asc"
  | "generation_asc"
  | "generation_desc";

const MEMBER_LIST_PAGE_SIZE = 24;
const VALID_VIEWS = new Set<ViewMode>(["list", "tree", "mindmap"]);
const VALID_FILTERS = new Set<ListFilterOption>([
  "all",
  "male",
  "female",
  "in_law_female",
  "in_law_male",
  "deceased",
  "first_child",
]);
const VALID_SORTS = new Set<ListSortOption>([
  "birth_asc",
  "birth_desc",
  "name_asc",
  "name_desc",
  "updated_desc",
  "updated_asc",
  "generation_asc",
  "generation_desc",
]);

const parseView = (value?: string): ViewMode => {
  if (value && VALID_VIEWS.has(value as ViewMode)) {
    return value as ViewMode;
  }
  return "list";
};

const parseFilter = (value?: string): ListFilterOption => {
  if (value && VALID_FILTERS.has(value as ListFilterOption)) {
    return value as ListFilterOption;
  }
  return "all";
};

const parseSort = (value?: string): ListSortOption => {
  if (value && VALID_SORTS.has(value as ListSortOption)) {
    return value as ListSortOption;
  }
  return "updated_desc";
};

const parsePage = (value?: string): number => {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return 1;
  }
  return parsed;
};

const parseGeneration = (value?: string): number | null => {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
};

interface PageProps {
  searchParams: Promise<{
    view?: string;
    rootId?: string;
    listSearch?: string;
    listFilter?: string;
    listSort?: string;
    listPage?: string;
    listGeneration?: string;
    listBranch?: string;
  }>;
}

export default async function FamilyTreePage({ searchParams }: PageProps) {
  const params = await searchParams;
  const currentView = parseView(params.view);
  const listSearch = params.listSearch?.trim() ?? "";
  const listFilter = parseFilter(params.listFilter);
  const listSort = parseSort(params.listSort);
  const listPage = parsePage(params.listPage);
  const listGeneration = parseGeneration(params.listGeneration);
  const listBranch = params.listBranch?.trim() ?? "";
  const hasListSearch = normalizeForSearch(listSearch).length > 0;

  const profile = await getProfile();
  const canEdit = profile?.role === "admin" || profile?.role === "editor";
  let persons: Person[] = [];
  let relationships: Relationship[] = [];
  let listPersons: Person[] = [];
  let listTotal = 0;

  if (currentView === "list") {
    // Real server-side pagination: filters, sort, trigram-indexed `name_search` match + count.
    const data = await serverFetch<{ persons: Person[]; total: number }>(
      personsEndpoints.list,
      {
        query: {
          page: listPage,
          pageSize: MEMBER_LIST_PAGE_SIZE,
          q: hasListSearch ? listSearch : undefined,
          filter: listFilter,
          sort: listSort,
          generation: listGeneration ?? undefined,
          branch: listBranch || undefined,
        },
      },
    );
    listPersons = data.persons ?? [];
    listTotal = data.total ?? 0;
  } else {
    // Tree/mindmap view needs the full graph (root picker, ancestor walking, adjacency).
    const graph = await serverFetch<{
      persons: Person[];
      relationships: Relationship[];
    }>(genealogyEndpoints.graph);
    persons = graph.persons ?? [];
    relationships = graph.relationships ?? [];
  }

  return (
    <DashboardProvider>
      <ViewToggle />
      <DashboardViews
        persons={persons}
        relationships={relationships}
        canEdit={canEdit}
        listPersons={listPersons}
        listQueryState={{
          searchTerm: listSearch,
          filterOption: listFilter,
          sortOption: listSort,
          generationFilter: listGeneration ? String(listGeneration) : "",
          branchFilter: listBranch,
          page: listPage,
          pageSize: MEMBER_LIST_PAGE_SIZE,
          total: listTotal,
        }}
      />

      <MemberDetailModal />
    </DashboardProvider>
  );
}


"use client";

import { authedFetch } from "@/lib/api/client";
import { Person } from "@/types";
import { matchesSearchQuery } from "@/utils/textSearch";
import { AnimatePresence, motion } from "framer-motion";
import { Check, ChevronDown, Database, Search } from "lucide-react";
import Image from "next/image";
import { useEffect, useMemo, useRef, useState } from "react";
import DefaultAvatar from "./DefaultAvatar";
import { FemaleIcon, MaleIcon } from "./GenderIcons";

const getGenderStyle = (gender: string) => {
  if (gender === "male") return "bg-sky-100 text-sky-600";
  if (gender === "female") return "bg-rose-100 text-rose-600";
  return "bg-stone-100 text-stone-600";
};

const getAvatarBg = (gender: string) => {
  if (gender === "male") return "bg-linear-to-br from-sky-400 to-sky-700";
  if (gender === "female") return "bg-linear-to-br from-rose-400 to-rose-700";
  return "bg-linear-to-br from-stone-400 to-stone-600";
};

interface ServerSearchConfig {
  endpoint: string;
  queryParam?: string;
  limit?: number;
  debounceMs?: number;
}

export default function PersonSelector({
  persons,
  selectedId,
  onSelect,
  placeholder = "Chọn người...",
  label = "Gốc hiển thị",
  className = "w-[70vw] sm:w-80",
  showAllOption = false,
  allOptionLabel = "Toàn bộ dữ liệu",
  featuredIds = [],
  serverSearch,
}: {
  persons: Person[];
  selectedId?: string | null;
  onSelect: (id: string | null) => void;
  placeholder?: string;
  label?: string;
  className?: string;
  showAllOption?: boolean;
  allOptionLabel?: string;
  featuredIds?: string[];
  serverSearch?: ServerSearchConfig;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState("");
  const [remotePersons, setRemotePersons] = useState<Person[]>([]);
  const [isRemoteLoading, setIsRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);

  const dropdownRef = useRef<HTMLDivElement>(null);
  const latestRequestSeqRef = useRef(0);

  const currentPerson = persons.find((p) => p.id === selectedId);

  const filteredPersons = useMemo(
    () =>
      persons.filter((p) =>
        matchesSearchQuery([p.full_name, p.birth_year, p.generation], searchTerm),
      ),
    [persons, searchTerm],
  );

  const featuredIdSet = useMemo(() => new Set(featuredIds), [featuredIds]);
  const showFeaturedHighlight = searchTerm.trim().length === 0;
  const displayedPersons = serverSearch ? remotePersons : filteredPersons;

  const handleSelect = (personId: string | null) => {
    onSelect(personId);
    setIsOpen(false);
    setSearchTerm("");
    setDebouncedSearchTerm("");
    setRemoteError(null);
  };

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (!serverSearch) return;

    const timeoutId = window.setTimeout(() => {
      setDebouncedSearchTerm(searchTerm.trim());
    }, serverSearch.debounceMs ?? 300);

    return () => window.clearTimeout(timeoutId);
  }, [searchTerm, serverSearch]);

  useEffect(() => {
    if (!serverSearch || !isOpen) return;

    const controller = new AbortController();
    const requestSeq = ++latestRequestSeqRef.current;

    const run = async () => {
      setIsRemoteLoading(true);
      setRemoteError(null);

      try {
        const url = new URL(serverSearch.endpoint, window.location.origin);
        url.searchParams.set(serverSearch.queryParam ?? "q", debouncedSearchTerm);
        url.searchParams.set("limit", String(serverSearch.limit ?? 60));

        const response = await authedFetch(url.toString(), {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Search failed with status ${response.status}`);
        }

        const payload = (await response.json()) as { persons?: Person[] };
        const nextPersons = Array.isArray(payload.persons) ? payload.persons : [];
        if (requestSeq !== latestRequestSeqRef.current || controller.signal.aborted) {
          return;
        }
        setRemotePersons(nextPersons);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        if (requestSeq !== latestRequestSeqRef.current || controller.signal.aborted) {
          return;
        }
        setRemotePersons([]);
        setRemoteError("Không tải được dữ liệu tìm kiếm.");
      } finally {
        if (
          !controller.signal.aborted &&
          requestSeq === latestRequestSeqRef.current
        ) {
          setIsRemoteLoading(false);
        }
      }
    };

    void run();

    return () => controller.abort();
  }, [debouncedSearchTerm, isOpen, serverSearch]);

  return (
    <div className={`relative ${className}`} ref={dropdownRef}>
      <button
        onClick={() => setIsOpen(!isOpen)}
        className={`w-full flex items-center gap-3 bg-white/60 border rounded-xl px-3 py-2 text-sm shadow-sm transition-all duration-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 group
          ${isOpen ? "border-amber-300 bg-white shadow-md ring-2 ring-amber-500/10" : "border-stone-200/60 hover:border-amber-300 hover:bg-white/90 hover:shadow-md"}`}
      >
        <div className="relative shrink-0">
          <div
            className={`size-8 rounded-full flex items-center justify-center text-xs font-bold overflow-hidden ring-2 ring-white shadow-xs
            ${
              currentPerson
                ? `${getAvatarBg(currentPerson.gender)} text-white`
                : showAllOption && selectedId === null
                  ? "bg-stone-500 text-white"
                  : "bg-stone-100 text-stone-400"
            }`}
          >
            {currentPerson ? (
              currentPerson.avatar_url ? (
                <Image
                  unoptimized
                  src={currentPerson.avatar_url}
                  alt={currentPerson.full_name}
                  width={32}
                  height={32}
                  className="h-full w-full object-cover"
                />
              ) : (
                <DefaultAvatar gender={currentPerson.gender} />
              )
            ) : showAllOption && selectedId === null ? (
              <Database className="size-4" />
            ) : (
              "?"
            )}
          </div>
          {currentPerson && (
            <div
              className={`absolute -bottom-0.5 -right-0.5 size-3.5 rounded-full ring-2 ring-white shadow-xs flex items-center justify-center ${getGenderStyle(currentPerson.gender)}`}
            >
              {currentPerson.gender === "male" ? (
                <MaleIcon className="size-2.5" />
              ) : currentPerson.gender === "female" ? (
                <FemaleIcon className="size-2.5" />
              ) : null}
            </div>
          )}
        </div>

        <div className="flex-1 min-w-0 text-left">
          {label && (
            <p className="text-[10px] font-bold text-stone-400 uppercase tracking-widest leading-none mb-0.5">
              {label}
            </p>
          )}
          <p className="truncate text-stone-800 font-semibold select-none leading-tight">
            {currentPerson
              ? `${currentPerson.full_name} ${currentPerson.birth_year ? `(${currentPerson.birth_year})` : ""}`
              : showAllOption && !selectedId
                ? allOptionLabel
                : placeholder}
          </p>
        </div>

        <motion.div
          animate={{ rotate: isOpen ? 180 : 0 }}
          transition={{ duration: 0.3, ease: "easeInOut" }}
        >
          <ChevronDown
            className={`size-4 shrink-0 transition-colors ${isOpen ? "text-amber-600" : "text-stone-400 group-hover:text-stone-600"}`}
          />
        </motion.div>
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: 8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className="absolute z-50 w-full mt-2 bg-white/95 backdrop-blur-xl border border-stone-200/80 rounded-xl shadow-xl max-h-80 flex flex-col overflow-hidden ring-1 ring-black/5"
          >
            <div className="p-2 border-b border-stone-100/80 bg-stone-50/50 backdrop-blur-sm sticky top-0 z-10">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-stone-400" />
                <input
                  type="text"
                  className="w-full text-stone-900 placeholder-stone-400 bg-white border border-stone-200/80 rounded-lg pl-9 pr-3 py-2 text-sm outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 transition-all shadow-sm"
                  placeholder="Tìm thành viên..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  autoFocus
                />
              </div>
            </div>
            <div className="overflow-y-auto flex-1 p-1.5 custom-scrollbar">
              {serverSearch && isRemoteLoading ? (
                <div className="px-4 py-10 text-center">
                  <div className="mx-auto mb-3 size-7 rounded-full border-2 border-amber-500 border-t-transparent animate-spin" />
                  <p className="text-sm font-medium text-stone-600">Đang tìm kiếm...</p>
                </div>
              ) : (
                <>
              {showAllOption && searchTerm.toLowerCase() === "" && (
                <button
                  onClick={() => handleSelect(null)}
                  className={`w-full flex items-center gap-3 px-3 py-2 text-sm rounded-lg transition-all duration-200 group/item mb-1
                     ${
                       selectedId === null
                         ? "bg-amber-50 text-amber-900 border border-amber-200/50 shadow-sm"
                         : "text-stone-700 hover:bg-stone-100/80 border border-transparent"
                     }`}
                >
                  <div className="relative shrink-0">
                    <div className="size-8 rounded-full bg-stone-500 flex items-center justify-center text-white ring-1 ring-white shadow-xs">
                      <Database className="size-4" />
                    </div>
                  </div>
                  <div className="flex-1 min-w-0 text-left">
                    <p
                      className={`truncate ${selectedId === null ? "font-bold" : "font-medium group-hover/item:text-stone-900"}`}
                    >
                      {allOptionLabel}
                    </p>
                  </div>
                  {selectedId === null && (
                    <Check className="size-4 text-amber-600 shrink-0" />
                  )}
                </button>
              )}

              {displayedPersons.length > 0 ? (
                <div className="space-y-0.5">
                  {displayedPersons.map((person) => {
                    const isSelected = person.id === selectedId;
                    const isFeatured =
                      showFeaturedHighlight && featuredIdSet.has(person.id);
                    return (
                      <button
                        key={person.id}
                        onClick={() => handleSelect(person.id)}
                        className={`w-full flex items-center gap-3 px-3 py-2 text-sm rounded-lg transition-all duration-200 group/item
                          ${
                            isSelected
                              ? "bg-amber-50 text-amber-900 border border-amber-200/50 shadow-sm"
                              : isFeatured
                                ? "bg-gradient-to-b from-red-800 via-red-700 to-red-800 text-amber-300  shadow-[0_0_20px_rgba(220,38,38,0.3)] border border-blue-200/70 shadow-xs"
                              : "text-stone-700 hover:bg-stone-100/80 border border-transparent"
                          }`}
                      >
                        <div className="relative shrink-0">
                          <div
                            className={`size-8 rounded-full flex items-center justify-center text-[10px] font-bold text-white overflow-hidden ring-1 ring-white shadow-xs
                            ${getAvatarBg(person.gender)}`}
                          >
                            {person.avatar_url ? (
                              <Image
                                unoptimized
                                src={person.avatar_url}
                                alt={person.full_name}
                                width={32}
                                height={32}
                                className="h-full w-full object-cover"
                              />
                            ) : (
                              <DefaultAvatar gender={person.gender} />
                            )}
                          </div>
                          <div
                            className={`absolute -bottom-0.5 -right-0.5 size-3.5 rounded-full ring-1 ring-white shadow-xs flex items-center justify-center ${getGenderStyle(person.gender)}`}
                          >
                            {person.gender === "male" ? (
                              <MaleIcon className="size-2.5" />
                            ) : person.gender === "female" ? (
                              <FemaleIcon className="size-2.5" />
                            ) : null}
                          </div>
                        </div>

                        <div className="flex-1 min-w-0 text-left">
                          <p
                            className={`truncate text-xs sm:text-sm ${isSelected ? "font-bold" : "font-medium group-hover/item:text-stone-900"}`}
                          >
                            {person.full_name}{" "}
                            {person.birth_year ? (
                              <span className={`${isFeatured && !isSelected ? "text-amber-300" : "text-stone-400"} font-normal`}>
                                ({person.birth_year})
                              </span>
                            ) : null}
                          </p>
                          {person.generation != null && (
                            <p
                              className={`text-[12px] sm:text-[14px] ${
                                isFeatured && !isSelected
                                  ? "text-amber-300"
                                  : "text-stone-400"
                              } font-medium`}
                            >
                              Đời thứ {person.generation}
                            </p>
                          )}

                        </div>

                        {isSelected && (
                          <Check className="size-4 text-amber-600 shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : remoteError ? (
                <div className="px-4 py-8 text-center text-sm text-red-600">
                  {remoteError}
                </div>
              ) : (
                <div className="px-4 py-8 text-center flex flex-col items-center justify-center gap-2">
                  <div className="size-10 rounded-full bg-stone-100 flex items-center justify-center mb-1">
                    <Search className="size-5 text-stone-300" />
                  </div>
                  <div className="text-sm font-medium text-stone-600">
                    Không tìm thấy kết quả
                  </div>
                  <div className="text-xs text-stone-400">
                    Thử tìm với tên khác
                  </div>
                </div>
              )}
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

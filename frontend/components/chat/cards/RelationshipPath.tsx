import type { PathNode, PersonProfileData, RelationshipData } from "@/types/ai-advisor";
import { initialOf, pathNodeMeta } from "./format";

interface RelationshipPathProps {
  relationship: RelationshipData;
  primaryPerson?: PersonProfileData | null;
  secondaryPerson?: PersonProfileData | null;
}

const CUSTOMS_NOTE =
  "Lưu ý: cách gọi có thể khác nhau theo tục lệ từng địa phương. Bạn nên tham khảo thêm ý kiến Trưởng tộc khi dùng trong văn bản chính thức.";

function toNode(p: PersonProfileData | null | undefined): PathNode | null {
  return p ? { id: p.id, full_name: p.full_name, generation: p.generation ?? null, branch: p.branch ?? null } : null;
}

/**
 * Straight lines (each step one generation further from A) read "Đời 7 → 8 → 9 → 10" as in the
 * design; paths that go up then down (siblings, cousins) name the people in between instead.
 */
function middleLabel(people: PathNode[], fallback: string[]): string {
  const middle = people.slice(1, -1);
  if (middle.length === 0) return fallback.length ? fallback.join(" → ") : "Trực hệ";
  const gens = people.map((n) => n.generation);
  const numeric = gens.every((g): g is number => typeof g === "number");
  const monotonic =
    numeric && (gens.every((g, i) => i === 0 || g === gens[i - 1] + 1) || gens.every((g, i) => i === 0 || g === gens[i - 1] - 1));
  if (monotonic) return `Đời ${middle.map((n) => n.generation).join(" → ")}`;
  return middle.map((n) => n.full_name).join(" → ");
}

function Node({ node, tone }: { node: PathNode; tone: "red" | "blue" }) {
  const meta = pathNodeMeta(node);
  return (
    <div className="flex w-[130px] shrink-0 flex-col items-center gap-1.5 text-center" data-testid="path-node">
      <span
        aria-hidden
        className={`flex size-10 items-center justify-center rounded-full font-serif text-base font-bold ${
          tone === "red"
            ? "border border-heritage-gold/30 bg-heritage-red text-white"
            : "bg-[#DFF2FE] text-[#0084D1]"
        }`}
      >
        {initialOf(node.full_name)}
      </span>
      <span className="text-[13px] font-bold leading-tight text-stone-900">{node.full_name}</span>
      {meta && <span className="text-[11.5px] text-stone-500">{meta}</span>}
    </div>
  );
}

/**
 * Relationship answer (pen 07c): A → intermediate generations → B, the "Cách xưng hô" table
 * (A gọi B / B gọi A) and the customs note. The path turns vertical below 640px.
 */
export default function RelationshipPath({ relationship, primaryPerson, secondaryPerson }: RelationshipPathProps) {
  const people = relationship.path_people ?? [];
  const a = people[0] ?? toNode(primaryPerson);
  const b = people.length > 1 ? people[people.length - 1] : toNode(secondaryPerson);
  const nameA = primaryPerson?.full_name ?? a?.full_name ?? "Người thứ nhất";
  const nameB = secondaryPerson?.full_name ?? b?.full_name ?? "Người thứ hai";

  return (
    <div className="@container flex flex-col gap-3" data-testid="relationship-card">
      {a && b && (
        <figure
          className="flex flex-col items-center gap-3 rounded-[14px] border border-altar-wood/10 bg-white p-4 @md:flex-row @md:items-start @md:justify-between @md:gap-2"
          aria-label={`Quan hệ giữa ${a.full_name} và ${b.full_name}`}
        >
          <Node node={a} tone="red" />
          <div className="flex flex-1 flex-col items-center gap-1.5 self-stretch @md:self-auto @md:pt-[14px]">
            <span className="h-8 w-0.5 bg-heritage-gold @md:h-0.5 @md:w-full" aria-hidden />
            <figcaption className="max-w-full text-center text-[11px] font-semibold text-[#BB4D00]" data-testid="path-label">
              {middleLabel(a && b ? [a, ...people.slice(1, -1), b] : people, relationship.path_labels)}
            </figcaption>
            <span className="h-8 w-0.5 bg-heritage-gold @md:hidden" aria-hidden />
          </div>
          <Node node={b} tone="blue" />
        </figure>
      )}

      {(relationship.a_calls_b || relationship.b_calls_a) && (
        <section aria-label="Cách xưng hô">
          <h4 className="mb-2 text-[15.5px] font-bold leading-[1.7] text-stone-900">Cách xưng hô</h4>
          <div className="overflow-x-auto rounded-xl border border-altar-wood/10">
            <table className="w-full border-collapse text-[13px]" data-testid="xung-ho-table">
              <thead>
                <tr className="bg-altar-wood/[0.04] text-left text-stone-500">
                  <th scope="col" className="w-[42%] px-3.5 py-2.5 font-semibold">Người hỏi</th>
                  <th scope="col" className="px-3.5 py-2.5 font-semibold">Cách gọi / xưng</th>
                </tr>
              </thead>
              <tbody className="bg-white text-stone-800">
                {relationship.a_calls_b && (
                  <tr className="border-t border-altar-wood/10">
                    <th scope="row" className="px-3.5 py-2.5 text-left font-medium">{nameA} gọi {nameB}</th>
                    <td className="px-3.5 py-2.5">“{relationship.a_calls_b}”</td>
                  </tr>
                )}
                {relationship.b_calls_a && (
                  <tr className="border-t border-altar-wood/10">
                    <th scope="row" className="px-3.5 py-2.5 text-left font-medium">{nameB} gọi {nameA}</th>
                    <td className="px-3.5 py-2.5">“{relationship.b_calls_a}”</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <p className="text-sm leading-relaxed text-stone-500">{CUSTOMS_NOTE}</p>
    </div>
  );
}

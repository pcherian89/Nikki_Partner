import { AREAS } from "../../shared/areas";
import { useAreaFilter } from "../areaFilter";

/**
 * The area an item belongs to, as a small tag in that area's colour ("Sutherland"). Pass every id the item is known
 * by. Nothing shows for items with no area, or when the page is already focused on one area.
 */
export function AreaTag({ ids, map }: { ids: string[]; map: Record<string, string> | undefined }) {
  const focus = useAreaFilter();
  if (focus.area) return null;
  const id = ids.map((x) => map?.[x]).find((a) => a && a !== "none");
  const area = AREAS.find((a) => a.id === id);
  if (!area) return null;
  return (
    <span className="area-tag" data-area={area.id}>
      {area.short}
    </span>
  );
}

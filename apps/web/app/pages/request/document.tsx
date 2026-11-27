// One exact change to a document, approved on its own.
import { DocChange } from "../../ui/Docs";
import type { Sheet } from "./sheet";

/** The change, as the document would show it. */
export function DocWritePart({ s }: { s: Sheet }) {
  const { r, docWrite } = s;
  return (
    <>
      {docWrite && (
        <div className="pp-doc">
          <DocChange template={r.template_ref} params={r.params} />
        </div>
      )}
    </>
  );
}

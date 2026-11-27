// The catalog (GET /v1/catalog), which the page would get in its setup:
// the copy the server serves. Imported first by every test file.
import { setCatalog, type Catalog } from "../app/catalog";
import catalog from "../../../contracts/catalog/catalog.json";

setCatalog(catalog as unknown as Catalog);

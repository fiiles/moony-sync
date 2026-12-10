// "Parse the body, set the person's access, answer the view": the one path shared by the operator
// interface and the admin API.

import type { Stores } from "./app.js";
import { errorResponse, json, readObject, type BodyShare } from "./http.js";
import { parseAccess, type Person } from "./people.js";

/** PUT of a person's access. `view` builds the answer from the saved person. 404 person_not_found
 *  comes before the body is read; 400 invalid_request / invalid_access for a bad body. */
export async function putPersonAccess(
  stores: Pick<Stores, "people">,
  id: string,
  request: Request,
  maxBytes: number,
  share: BodyShare,
  view: (person: Person) => unknown,
): Promise<Response> {
  if (!stores.people.get(id)) return errorResponse(404, "person_not_found");
  const body = await readObject(request, maxBytes, share);
  if (body instanceof Response) return body;
  const access = parseAccess(body);
  if ("error" in access) return errorResponse(400, access.error);
  const set = stores.people.setAccess(id, access);
  if (!set.ok) return errorResponse(set.status, set.error);
  return json(view(stores.people.get(id)!));
}

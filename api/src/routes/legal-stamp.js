import { route } from '../services/legal/core.js';
import { letterheadImages, stampDocument } from '../services/legal/document-stamp.js';

export function stamp(router) {
  // The marks are placed in the browser: the server receives millimetres from the top-left corner of each page.
  router.post('/documents/:id/stamp',route(async(c,req)=>stampDocument(c,req.user,req.params.id,req.body??{})));
  router.get('/letterheads/:id/images',route(async(c,req)=>letterheadImages(c,req.user,req.params.id)));
}

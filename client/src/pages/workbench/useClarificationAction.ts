import { useMemo } from 'react';
import { actOnClarification } from '@client/src/api/letters';
import { registerDocument } from '@client/src/api/documents';
import { uploadFile } from '@client/src/components/business-ui/api/files/service';
import { generateIdempotencyKey } from '@client/src/utils/format';
import { clarificationRetry } from './clarification-retry';

export function useClarificationAction(projectId: string, supplierId: string, scope: string) {
  return useMemo(() => {
    const retry = clarificationRetry(generateIdempotencyKey);
    // A failed command must reuse the same registered documents on retry.
    const registered = new WeakMap<File, string>();
    async function uploadFiles(files: File[]) {
      const ids: string[] = [];
      for (const file of files) {
        let id = registered.get(file);
        if (!id) {
          const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
          const contentSha256 = Array.from(new Uint8Array(hash), (b) =>
            b.toString(16).padStart(2, '0'),
          ).join('');
          const up = await uploadFile(file);
          const doc = await registerDocument({
            projectId,
            supplierId,
            fileName: file.name,
            fileExt: file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() : undefined,
            fileSize: file.size,
            storageType: 'dataloom',
            bucketId: up.bucketId,
            storagePath: up.filePath,
            fileUrl: up.url,
            containsPrice: true,
            contentSha256,
            uploadRequestId: generateIdempotencyKey('clar-file'),
          });
          id = doc.id;
          registered.set(file, id);
        }
        ids.push(id);
      }
      return ids;
    }
    return {
      uploadFiles,
      submit: (request: Parameters<typeof retry>[0]) =>
        retry(request, (payload) => actOnClarification(projectId, payload)),
    };
  }, [projectId, supplierId, scope]);
}

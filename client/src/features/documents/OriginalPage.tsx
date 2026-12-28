import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { listDocuments, listSupplierQualifications } from '../../api/documents';
import { ReviewSource } from '../../pages/workbench/ReviewSource';
import { getApiErrorStatus } from '../../utils/format';

export default function OriginalPage() {
  const { id } = useParams();
  const [query] = useSearchParams();
  const project = query.get('project') || '';
  const supplier = query.get('supplier') || '';
  const valid = !!id && /^[\w-]+$/.test(project || supplier);
  const files = useQuery({
    queryKey: ['original-files', project, supplier],
    queryFn: () => project ? listDocuments(project) : listSupplierQualifications(supplier),
    enabled: valid,
  });
  const file = files.data?.find(doc => doc.id === id);
  const status = getApiErrorStatus(files.error);
  if (!file) return <main className="space-y-4 p-6 text-sm">
    <p role="status">{!valid ? '文件链接不完整' : files.isLoading ? '正在读取原件…' :
      status === 401 || status === 403 ? '当前账号无权查看这份原件' :
      files.isError ? '读取原件失败，请刷新重试' : '文件已移除或不在当前可查看范围内'}</p>
    <Link to="/" className="underline">返回平台</Link>
  </main>;
  const positive = (name: string) => {
    const n = Number(query.get(name));
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  };
  const page = positive('page');
  const xy = (name: string) => {
    const n = Number(query.get(name));
    return query.has(name) && Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
  };
  return <main className="h-dvh">
    <ReviewSource key={file.id} inline projectId={project}
      docs={[file]}
      location={{row:positive('row'),sheet:query.get('sheet') || undefined}}
      initial={page ? {documentId:file.id, page, x:xy('x'), y:xy('y')} : undefined} />
  </main>;
}

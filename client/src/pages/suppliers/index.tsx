import { originalRoute } from '../../features/documents/source-location';
import { OneLine } from '../../components/OneLine';
import { matchesName } from '@client/src/utils/name-search';
import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Building2,
  ExternalLink,
  FileCheck2,
  FileUp,
  Loader2,
  Pencil,
  Phone,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { logger } from '@lark-apaas/client-toolkit/logger';
import { uploadFile } from '@client/src/components/business-ui/api/files/service';
import * as api from '@client/src/api';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@client/src/components/ui/alert-dialog';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import { Label } from '@client/src/components/ui/label';
import { Skeleton } from '@client/src/components/ui/skeleton';
import { Textarea } from '@client/src/components/ui/textarea';
import {

  extractApiErrorMessage,
  isApiConflictError,
  formatDateShort,
  formatFileSize,
} from '@client/src/utils/format';
import {
  INVITATION_STATUS_LABELS,
  type DocumentDto,
  type SupplierDto,
} from '@shared/api.interface';

const CAPABILITY_PRESETS: string[] = [
  '破碎',
  '筛分',
  '球磨',
  '浮选',
  '搅拌',
  '浓缩',
  '磁选',
  '旋流脱水',
  '重选',
  '泵阀',
  '电气控制',
  'EPC总包',
];

const SuppliersPage: React.FC = () => {
  const queryClient = useQueryClient();
  const qualInputRef = useRef<HTMLInputElement | null>(null);

  const [keyword, setKeyword] = useState<string>('');
  const details = useRef<HTMLDivElement>(null);
  const lastSupplier = useRef<HTMLButtonElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState<boolean>(false);

  // Unified Create / Edit Supplier Modal
  const [openModal, setOpenModal] = useState<boolean>(false);
  const [editingSupplier, setEditingSupplier] = useState<SupplierDto | null>(null);
  const [keepOpenAfterCreate, setKeepOpenAfterCreate] = useState<boolean>(false);

  const [code, setCode] = useState<string>('');
  const [name, setName] = useState<string>('');
  const [shortName, setShortName] = useState<string>('');
  const [contactName, setContactName] = useState<string>('');
  const [contactPhone, setContactPhone] = useState<string>('');
  const [capabilitiesText, setCapabilitiesText] = useState<string>('');
  const [notes, setNotes] = useState<string>('');

  // Confirm delete / archive dialog
  const [confirmDelete, setConfirmDelete] = useState<SupplierDto | null>(null);
  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState<DocumentDto | null>(null);

  // Supplier qualification upload dialog state
  const [openUploadModal, setOpenUploadModal] = useState<boolean>(false);
  const [pendingQualFiles, setPendingQualFiles] = useState<File[]>([]);
  const [qualValidUntil, setQualValidUntil] = useState<string>('');
  const [qualNotes, setQualNotes] = useState<string>('');
  const [uploadingQual, setUploadingQual] = useState<boolean>(false);

  const { data: me } = useQuery({
    queryKey: ['auth-me'],
    queryFn: api.access.getCurrentUserAccess,
    staleTime: 60_000,
  });

  const { data: suppliers = [], isLoading, isError, refetch } = useQuery({
    queryKey: ['suppliers'],
    queryFn: api.requirements.listSuppliers,
  });

  const canMaintainSuppliers =
    me?.canMaintainSuppliers === true || (suppliers.length > 0 && suppliers[0].canMaintain === true);
  const canViewSupplierDocs = me?.canViewSupplierDocs !== false;

  const { data: history = [] } = useQuery({
    queryKey: ['supplier-history', selectedId],
    queryFn: () => api.sourcing.listSupplierHistory(selectedId as string),
    enabled: Boolean(selectedId),
  });

  const { data: qualifications = [] } = useQuery({
    queryKey: ['supplier-qualifications', selectedId],
    queryFn: () => api.documents.listSupplierQualifications(selectedId as string),
    enabled: Boolean(selectedId) && canViewSupplierDocs,
  });

  const resetForm = (): void => {
    setCode('');
    setName('');
    setShortName('');
    setContactName('');
    setContactPhone('');
    setCapabilitiesText('');
    setNotes('');
  };

  const openCreateDialog = (): void => {
    setEditingSupplier(null);
    resetForm();
    setOpenModal(true);
  };

  const openEditDialog = (sup: SupplierDto): void => {
    setEditingSupplier(sup);
    setCode(sup.code);
    setName(sup.name);
    setShortName(sup.shortName ?? '');
    setContactName(sup.contacts[0]?.name ?? '');
    setContactPhone(sup.contacts[0]?.phone ?? sup.contacts[0]?.wechat ?? '');
    setCapabilitiesText(sup.capabilities.join(', '));
    setNotes(sup.notes ?? '');
    setOpenModal(true);
  };

  const parseCaps = (text: string): string[] =>
    Array.from(
      new Set(
        text
          .split(/[,，、]/)
          .map((x: string) => x.trim())
          .filter(Boolean),
      ),
    );

  const togglePresetCapability = (cap: string): void => {
    const current: string[] = parseCaps(capabilitiesText);
    const next: string[] = current.includes(cap)
      ? current.filter((x: string) => x !== cap)
      : [...current, cap];
    setCapabilitiesText(next.join(', '));
  };

  const createMutation = useMutation({
    mutationFn: api.requirements.createSupplier,
    retry: false,
    onSuccess: (created: SupplierDto) => {
      toast.success(`供应商「${created.shortName || created.name}」已加入公司库`);
      setSelectedId(created.id);
      resetForm();
      if (!keepOpenAfterCreate) {
        setOpenModal(false);
      }
      setKeepOpenAfterCreate(false);
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    },
    onError: (err: unknown) => {
      setKeepOpenAfterCreate(false);
      toast.error(extractApiErrorMessage(err, '创建供应商失败'));
    },
  });

  const updateMutation = useMutation({
    mutationFn: () => {
      if (!editingSupplier) throw new Error('未选中待编辑供应商');
      const restContacts = editingSupplier.contacts.slice(1);
      const updatedContacts = contactName.trim()
        ? [{ ...editingSupplier.contacts[0], name: contactName.trim(), phone: contactPhone.trim() || undefined }, ...restContacts]
        : restContacts;
      return api.requirements.updateSupplier(editingSupplier.id, {
        name: name.trim(),
        shortName: shortName.trim() || undefined,
        contacts: updatedContacts,
        capabilities: parseCaps(capabilitiesText),
        notes: notes.trim() || undefined,
        expectedLockVersion: editingSupplier.lockVersion,
      });
    },
    retry: false,
    onSuccess: (updated: SupplierDto) => {
      toast.success(`已更新供应商「${updated.shortName || updated.name}」`);
      setOpenModal(false);
      setEditingSupplier(null);
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    },
    onError: (err: unknown) => {
      if (isApiConflictError(err)) {
        void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
        setOpenModal(false);
        setEditingSupplier(null);
        toast.error(`${extractApiErrorMessage(err, '供应商档案已被他人修改')}（已自动刷新列表，请重新打开编辑）`);
        return;
      }
      toast.error(extractApiErrorMessage(err, '更新供应商失败'));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (supplierId: string) => api.requirements.deleteSupplier(supplierId),
    retry: false,
    onSuccess: (res) => {
      if (res.mode === 'deleted') {
        toast.success('该供应商未参与任何项目且无证照档案，已彻底删除');
        if (selectedId === res.supplierId) setSelectedId(null);
      } else {
        toast.success('该供应商存在项目往来或企业证照档案，已归档停用（历史数据完整保留）');
      }
      setConfirmDelete(null);
      void queryClient.invalidateQueries({ queryKey: ['suppliers'] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '删除/归档供应商失败')),
  });

  const deleteQualMutation = useMutation({
    mutationFn: (docId: string) => api.documents.deleteDocument(docId),
    retry: false,
    onSuccess: () => {
      toast.success('已删除该企业资质证照');
      setConfirmDeleteDoc(null);
      void queryClient.invalidateQueries({ queryKey: ['supplier-qualifications', selectedId] });
    },
    onError: (err: unknown) => toast.error(extractApiErrorMessage(err, '删除资质证照失败')),
  });

  const resetUploadForm = (): void => {
    setPendingQualFiles([]);
    setQualValidUntil('');
    setQualNotes('');
  };

  const handleUploadQualification = async (files: FileList | File[]): Promise<void> => {
    if (!selectedId) return;
    const list: File[] = Array.from(files);
    if (list.length === 0) return;
    setUploadingQual(true);
    try {
      for (const file of list) {
        const up = await uploadFile(file);
        const dotIdx: number = file.name.lastIndexOf('.');
        const ext: string = dotIdx >= 0 ? file.name.slice(dotIdx + 1).toLowerCase() : '';
        await api.documents.registerDocument({
          projectId: null,
          supplierId: selectedId,
          docScope: 'supplier_qualification',
          validUntil: qualValidUntil.trim() || null,
          fileName: file.name,
          fileExt: ext || undefined,
          fileSize: file.size,
          storageType: 'dataloom',
          bucketId: up.bucketId,
          storagePath: up.filePath,
          fileUrl: up.url,
          containsPrice: true,
          notes: qualNotes.trim() || undefined,
          uploadRequestId: `qual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        });
      }
      toast.success(`已上传 ${list.length} 份企业资质证照（全公司项目通用）`);
      resetUploadForm();
      setOpenUploadModal(false);
      void queryClient.invalidateQueries({ queryKey: ['supplier-qualifications', selectedId] });
    } catch (err: unknown) {
      logger.error('企业资质上传失败', err);
      toast.error(extractApiErrorMessage(err, '上传企业资质失败'));
    } finally {
      setUploadingQual(false);
    }
  };

  const activeCount: number = suppliers.filter((s: SupplierDto) => s.status !== 'inactive').length;
  const archivedCount: number = suppliers.length - activeCount;

  const filtered: SupplierDto[] = suppliers.filter((s: SupplierDto) => {
    if (!showArchived && s.status === 'inactive') return false;
    if (!keyword.trim()) return true;
    const kw: string = keyword.trim().toLowerCase();
    return (
      matchesName(kw,s.name,s.shortName,...(/^[a-z]$/.test(kw)?[]:[s.code,...s.capabilities]))
    );
  });

  // 桌面端首次进入默认选中第一家，避免右侧大面积留白
  useEffect(() => {
    if (selectedId || filtered.length === 0) return;
    if (typeof window !== 'undefined' && window.innerWidth >= 768) {
      setSelectedId(filtered[0].id);
    }
  }, [selectedId, filtered]);

  const selected: SupplierDto | undefined = suppliers.find((s: SupplierDto) => s.id === selectedId);
  const activeCapSet: Set<string> = new Set(parseCaps(capabilitiesText));

  const submitForm = (keepOpen: boolean): void => {
    if (editingSupplier) {
      updateMutation.mutate();
      return;
    }
    setKeepOpenAfterCreate(keepOpen);
    createMutation.mutate({
      code: code.trim(),
      name: name.trim(),
      shortName: shortName.trim() || undefined,
      contacts: contactName.trim()
        ? [{ name: contactName.trim(), phone: contactPhone.trim() || undefined }]
        : [],
      capabilities: parseCaps(capabilitiesText),
      notes: notes.trim() || undefined,
    });
  };

  return (
    <div className="proc-page supplier-page space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-2.5">
          <h1 className="text-xl font-semibold tracking-tight text-slate-950">公司级供应商库</h1>
          {!canMaintainSuppliers && !isLoading ? (
            <Badge variant="outline" className="border-slate-200 bg-slate-50 text-xs text-slate-600">
              只读
            </Badge>
          ) : null}
          <span className="text-xs text-slate-500 tabular-nums">
            在库 {activeCount} 家{archivedCount > 0 ? ` · 归档 ${archivedCount} 家` : ''}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {archivedCount > 0 ? (
            <Button
              type="button"
              size="sm"
              variant={showArchived ? 'secondary' : 'outline'}
              className="h-8 text-xs"
              onClick={() => setShowArchived((v: boolean) => !v)}
            >
              {showArchived ? `隐藏归档 (${archivedCount})` : `查看归档 (${archivedCount})`}
            </Button>
          ) : null}
          {canMaintainSuppliers ? (
            <Button
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={isLoading || isError}
              onClick={openCreateDialog}
            >
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              新增供应商
            </Button>
          ) : null}
        </div>
      </div>

      <div className="supplier-split">
        <div className="supplier-list flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xs">
          <div className="shrink-0 border-b border-slate-200/90 bg-slate-50/70 p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <Input
                className="h-8 bg-white pl-8 pr-7 text-xs shadow-none"
                placeholder="搜索名称、简称、编号或供货能力..."
                value={keyword}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeyword(e.target.value)}
              />
              {keyword ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setKeyword('')}
                  className="absolute right-1.5 top-1 grid size-6 place-items-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
            {keyword.trim() ? (
              <div className="mt-1.5 px-0.5 text-xs text-slate-500 tabular-nums">
                匹配 {filtered.length} / {showArchived ? suppliers.length : activeCount} 家
              </div>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-auto overscroll-contain pb-12">
            {isLoading ? (
              <div className="divide-y divide-slate-100 p-3.5 space-y-3">
                {Array.from({ length: 6 }).map((_, idx: number) => (
                  <div key={idx} className="space-y-2 pt-2 first:pt-0">
                    <Skeleton className="h-4 w-48" />
                    <Skeleton className="h-3 w-36" />
                  </div>
                ))}
              </div>
            ) : isError ? (
              <div role="alert" className="p-6 text-sm text-slate-700">
                供应商读取失败，请检查连接或档案权限。
                <Button variant="outline" size="sm" className="ml-3" onClick={() => void refetch()}>重试</Button>
              </div>
            ) : filtered.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-500">
                暂无匹配供应商，可调整关键词或点击「新增供应商」。
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {filtered.map((s: SupplierDto) => {
                  const isArchived: boolean = s.status === 'inactive';
                  const isSelected: boolean = selectedId === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={(event) => {
                        lastSupplier.current = event.currentTarget;
                        setSelectedId(s.id);
                        requestAnimationFrame(() => {
                          if (!details.current) return;
                          details.current.scrollTop = 0;
                          if (window.innerWidth < 768) {
                            details.current.focus({ preventScroll: true });
                            details.current.scrollIntoView({ block: 'start' });
                          }
                        });
                      }}
                      className={`supplier-row block w-full border-l-[3px] px-3.5 py-2.5 text-left transition-colors ${
                        isSelected
                          ? 'border-l-[var(--m-graphite-dark)] bg-m-accent-bg/75'
                          : 'border-l-transparent hover:bg-slate-50'
                      } ${isArchived ? 'opacity-60' : ''}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 font-mono text-xs text-slate-400 tabular-nums">{s.code}</span>
                          {s.shortName ? (
                            <span
                              className={`shrink-0 rounded px-1.5 py-0 text-xs font-medium ${
                                isSelected
                                  ? 'bg-m-accent-bg/80 text-[var(--m-graphite-dark)]'
                                  : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {s.shortName}
                            </span>
                          ) : null}
                          {isArchived ? (
                            <span className="shrink-0 rounded bg-slate-200 px-1.5 py-0 text-xs text-slate-600">
                              已归档
                            </span>
                          ) : null}
                        </div>
                        <span className="shrink-0 truncate text-xs text-slate-500 tabular-nums max-w-[44%]">
                          {s.contacts[0] ? s.contacts[0].name : '待补联系人'}
                        </span>
                      </div>
                      <div
                        className={`mt-1 truncate text-sm font-medium leading-snug ${
                          isArchived
                            ? 'line-through text-slate-500'
                            : isSelected
                              ? 'text-[var(--m-graphite-dark)]'
                              : 'text-slate-900'
                        }`}
                        title={s.name}
                      >
                        {s.name}
                      </div>
                      {s.capabilities.length > 0 ? (
                        <div className="mt-1 truncate text-xs text-slate-500" title={s.capabilities.join(' · ')}>
                          {s.capabilities.join(' · ')}
                        </div>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="supplier-detail" ref={details} tabIndex={-1}>
          <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-2xs">
            {!selected ? (
              <div className="py-16 text-center text-sm text-slate-500">
                <Building2 className="mx-auto mb-2.5 h-8 w-8 text-slate-300" />
                从左侧选择供应商，查看联系人、企业资质与跨项目往来
              </div>
            ) : (
              <div className="space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs font-medium text-slate-600">
                        {selected.code}
                      </span>
                      {selected.shortName ? (
                        <span className="rounded border border-m-accent-border bg-m-accent-bg px-2 py-0.5 text-xs font-medium text-[var(--m-graphite-dark)]">
                          简称：{selected.shortName}
                        </span>
                      ) : null}
                      {selected.status === 'inactive' ? (
                        <Badge variant="secondary" className="text-xs">
                          已归档
                        </Badge>
                      ) : null}
                    </div>
                    <h2 className="mt-2 text-xl font-semibold tracking-tight text-slate-950">{selected.name}</h2>
                    {selected.notes ? (
                      <div className="mt-1.5 text-xs leading-5 text-slate-600"><OneLine text={selected.notes} /></div>
                    ) : null}
                    {selected.capabilities.length > 0 ? (
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {selected.capabilities.map((cap: string) => (
                          <span
                            key={cap}
                            className="rounded-md border border-slate-200/80 bg-slate-50 px-2 py-0.5 text-xs text-slate-700"
                          >
                            {cap}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 px-2 text-xs text-slate-500 md:hidden"
                      onClick={() => {
                        lastSupplier.current?.scrollIntoView({ block: 'center' });
                        lastSupplier.current?.focus({ preventScroll: true });
                      }}
                    >
                      ↑ 列表
                    </Button>
                    {selected.canMaintain ? (
                      <>
                        <Button
                          size="icon"
                          variant="outline"
                          aria-label="编辑供应商"
                          title="编辑供应商"
                          className="h-8 w-8 border-slate-200 text-slate-600 hover:border-m-accent-border hover:bg-m-accent-bg/70 hover:text-[var(--m-graphite-dark)]"
                          onClick={() => openEditDialog(selected)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="icon"
                          variant="outline"
                          aria-label="删除或归档供应商"
                          title="删除或归档供应商"
                          className="h-8 w-8 border-slate-200 text-slate-500 hover:border-m-danger-border hover:bg-m-danger-bg hover:text-m-danger"
                          onClick={() => setConfirmDelete(selected)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>

                {/* 联系人 */}
                <div className="space-y-2.5 border-t border-slate-100 pt-5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                    <Phone className="h-3.5 w-3.5 text-slate-400" />
                    联系人
                    {selected.contacts.length > 0 ? (
                      <span className="font-normal text-slate-400 tabular-nums">({selected.contacts.length})</span>
                    ) : null}
                  </div>
                  {selected.contacts.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-xs text-slate-500">
                      暂未登记联系人（点击右上角编辑图标补充）
                    </div>
                  ) : (
                    <div className={`grid gap-2.5 ${selected.contacts.length === 1 ? 'grid-cols-1' : 'sm:grid-cols-2'}`}>
                      {selected.contacts.map((c, idx: number) => (
                        <div
                          key={idx}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/60 px-3.5 py-2.5 text-xs"
                        >
                          <span className="font-semibold text-slate-900">{c.name}</span>
                          <div className="flex flex-wrap items-center gap-2 text-slate-600 tabular-nums">
                            {c.phone ? <span>{c.phone}</span> : null}
                            {c.wechat ? <span className="text-slate-500">微信：{c.wechat}</span> : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 企业资质证照档案（跨项目复用，仅可看价成员及管理员可见） */}
                {canViewSupplierDocs ? (
                <div className="space-y-3 border-t border-slate-100 pt-5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <ShieldCheck className="h-3.5 w-3.5 text-m-positive" />
                      企业资质证照档案
                      <span className="rounded bg-slate-100 px-1.5 py-0 font-normal text-slate-500 tabular-nums">
                        跨项目复用 · {qualifications.length}
                      </span>
                    </div>
                    {selected.canMaintain ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        disabled={uploadingQual}
                        onClick={() => {
                          resetUploadForm();
                          setOpenUploadModal(true);
                        }}
                      >
                        <Upload className="mr-1.5 h-3.5 w-3.5" />
                        上传证照
                      </Button>
                    ) : null}
                  </div>
                  {qualifications.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-xs text-slate-500">
                      营业执照、ISO 体系、业绩表传在这里，所有新项目自动复用，不用反复催厂重发
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {qualifications.map((doc: DocumentDto) => {
                        const previewUrl = originalRoute(doc);
                        return (
                          <div
                            key={doc.id}
                            className="flex items-center justify-between gap-3 rounded-lg border border-slate-200/80 bg-slate-50/60 px-3.5 py-2.5 text-xs transition-colors hover:border-slate-300 hover:bg-slate-50"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 font-medium text-slate-900">
                                <FileCheck2 className="h-3.5 w-3.5 shrink-0 text-m-positive" />
                                <OneLine text={doc.fileName} />
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
                                {doc.fileSize ? <span>{formatFileSize(doc.fileSize)}</span> : null}
                                <span className="text-slate-300">·</span>
                                <span>{doc.validUntil ? `有效至 ${doc.validUntil}` : '长期有效 / 未标期'}</span>
                                {doc.notes ? (
                                  <>
                                    <span className="text-slate-300">·</span>
                                    <span className="text-slate-600">{doc.notes}</span>
                                  </>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {previewUrl ? (
                                <Link
                                  to={previewUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:border-m-accent-border hover:bg-m-accent-bg hover:text-[var(--m-accent)]"
                                >
                                  查看
                                  <ExternalLink className="h-3 w-3" />
                                </Link>
                              ) : null}
                              {selected.canMaintain ? (
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="ghost"
                                  aria-label={`删除证照 ${doc.fileName}`}
                                  className="h-7 w-7 text-slate-400 hover:bg-m-danger-bg hover:text-m-danger"
                                  onClick={() => setConfirmDeleteDoc(doc)}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
                ) : null}

                {/* 跨项目询价往来 */}
                <div className="space-y-2.5 border-t border-slate-100 pt-5">
                  <div className="text-xs font-semibold text-slate-800">
                    跨项目询价往来
                    <span className="ml-1.5 font-normal text-slate-400 tabular-nums">({history.length})</span>
                  </div>
                  {history.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-3.5 py-3 text-xs text-slate-500">
                      尚无项目询价记录
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {history.map((h) => {
                        const statusLabel =
                          INVITATION_STATUS_LABELS[
                            h.status as keyof typeof INVITATION_STATUS_LABELS
                          ] ?? h.status;
                        const statusTone =
                          h.status === 'quoted' || h.status === 'awarded' || h.status === 'replied'
                            ? 'border-m-positive-border bg-m-positive-bg text-m-positive'
                            : h.status === 'clarifying'
                              ? 'border-m-accent-border bg-m-accent-bg text-m-accent'
                              : h.status === 'sent' || h.status === 'sent_waiting'
                                ? 'border-m-rule bg-white text-m-graphite'
                                : 'border-m-border bg-m-canvas text-m-muted';
                        return (
                          <div
                            key={h.invitationId}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-slate-50/60 px-3.5 py-2.5 text-xs transition-colors hover:border-slate-300 hover:bg-slate-50"
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {h.projectCode ? (
                                  <span
                                    title={h.projectName || h.projectCode}
                                    className="inline-flex shrink-0 items-center rounded border border-m-border bg-white px-1.5 py-0 font-mono text-xs font-semibold text-[var(--m-graphite-dark)]"
                                  >
                                    {h.projectCode}
                                  </span>
                                ) : null}
                                {h.projectName ? (
                                  <span className="max-w-[200px] truncate font-medium text-m-graphite" title={h.projectName}>
                                    {h.projectName}
                                  </span>
                                ) : null}
                                {h.projectCode || h.projectName ? (
                                  <span className="text-m-rule" aria-hidden="true">·</span>
                                ) : null}
                                <span className="font-medium text-slate-900">
                                  {h.roundTitle}（第 {h.roundNo} 轮）
                                </span>
                                <span className={`rounded border px-1.5 py-0 text-xs font-medium ${statusTone}`}>
                                  {statusLabel}
                                </span>
                              </div>
                              <div className="mt-1 text-xs text-slate-500 tabular-nums">
                                更新于 {formatDateShort(h.updatedAt)}
                              </div>
                            </div>
                            <Link
                              to={`/projects/${h.projectId}/workbench?invitationId=${h.invitationId}`}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--m-accent)] transition-colors hover:bg-m-accent-bg"
                            >
                              进入记录
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </Link>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 上传企业资质证照弹窗（收拢原常驻裸输入框，清晰串联选文件 + 有效期 + 说明） */}
      <Dialog
        open={openUploadModal}
        onOpenChange={(open: boolean) => {
          if (uploadingQual) return;
          setOpenUploadModal(open);
          if (!open) resetUploadForm();
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>上传企业资质证照</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>选择证照文件（支持 PDF / 图片 / Word，可多选）</Label>
              <input
                ref={qualInputRef}
                type="file"
                multiple
                accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx"
                className="hidden"
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                  if (e.target.files?.length) {
                    const pickedFiles = Array.from(e.target.files);
                    setPendingQualFiles((prev) => [...prev, ...pickedFiles]);
                    e.target.value = '';
                  }
                }}
              />
              <button
                type="button"
                disabled={uploadingQual}
                onClick={() => qualInputRef.current?.click()}
                className="flex w-full flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-4 py-5 text-xs text-slate-600 transition-colors hover:border-m-accent-border hover:bg-m-accent-bg/40 hover:text-[var(--m-graphite-dark)]"
              >
                <FileUp className="h-5 w-5 text-slate-400" />
                <span className="font-medium">点击选择本地文件</span>
                <span className="text-slate-400">上传后全公司项目自动复用</span>
              </button>
              {pendingQualFiles.length > 0 ? (
                <div className="max-h-36 space-y-1.5 overflow-auto rounded-lg border border-slate-200 bg-white p-2">
                  {pendingQualFiles.map((file, idx) => (
                    <div
                      key={`${file.name}-${file.size}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded bg-slate-50 px-2.5 py-1.5 text-xs"
                    >
                      <span className="truncate text-slate-800">{file.name}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-slate-400 tabular-nums">{formatFileSize(file.size)}</span>
                        <button
                          type="button"
                          aria-label={`移除文件 ${file.name}`}
                          disabled={uploadingQual}
                          onClick={() =>
                            setPendingQualFiles((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="grid size-5 place-items-center rounded text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="qual-valid-until">有效期至（选填）</Label>
                <Input
                  id="qual-valid-until"
                  aria-label="证照有效期至"
                  placeholder="如 2028-12-31"
                  value={qualValidUntil}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setQualValidUntil(e.target.value)
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="qual-notes">证照说明（选填）</Label>
                <Input
                  id="qual-notes"
                  aria-label="证照说明"
                  placeholder="如 营业执照 / ISO 认证"
                  value={qualNotes}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setQualNotes(e.target.value)
                  }
                />
              </div>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button
              variant="outline"
              disabled={uploadingQual}
              onClick={() => {
                setOpenUploadModal(false);
                resetUploadForm();
              }}
            >
              取消
            </Button>
            <Button
              disabled={uploadingQual || pendingQualFiles.length === 0}
              onClick={() => void handleUploadQualification(pendingQualFiles)}
            >
              {uploadingQual ? (
                <>
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  上传中...
                </>
              ) : (
                `确认上传${pendingQualFiles.length > 0 ? ` (${pendingQualFiles.length} 份)` : ''}`
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 统一新增 / 编辑供应商弹窗 */}
      <Dialog open={openModal} onOpenChange={setOpenModal}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingSupplier ? `编辑供应商：${editingSupplier.code}` : '新增供应商'}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="sup-code">
                  供应商编号 <span className="text-m-danger">*</span>
                </Label>
                <Input
                  id="sup-code"
                  disabled={Boolean(editingSupplier)}
                  placeholder="例如：SUP-001"
                  value={code}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCode(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sup-short">简称（比价表抬头显示）</Label>
                <Input
                  id="sup-short"
                  placeholder="例如：示例工业园 / 华南矿机"
                  value={shortName}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setShortName(e.target.value)
                  }
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sup-name">
                供应商全称 <span className="text-m-danger">*</span>
              </Label>
              <Input
                id="sup-name"
                placeholder="输入公司完整名称"
                value={name}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setName(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="sup-cname">主要联系人</Label>
                <Input
                  id="sup-cname"
                  placeholder="姓名"
                  value={contactName}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setContactName(e.target.value)
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sup-cphone">电话 / 微信</Label>
                <Input
                  id="sup-cphone"
                  placeholder="手机号"
                  value={contactPhone}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setContactPhone(e.target.value)
                  }
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sup-caps">供货能力标签（点选快速填入，支持补充自定义）</Label>
              <div className="flex flex-wrap gap-1.5">
                {CAPABILITY_PRESETS.map((cap: string) => {
                  const active: boolean = activeCapSet.has(cap);
                  return (
                    <button
                      key={cap}
                      type="button"
                      onClick={() => togglePresetCapability(cap)}
                      className={`rounded-full border px-2.5 py-0.5 text-xs transition-colors ${
                        active
                          ? 'border-[var(--m-graphite-dark)] bg-[var(--m-graphite-dark)] text-white'
                          : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {cap}
                    </button>
                  );
                })}
              </div>
              <Input
                id="sup-caps"
                placeholder="例如：破碎, 球磨, 浮选"
                value={capabilitiesText}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setCapabilitiesText(e.target.value)
                }
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sup-notes">备注</Label>
              <Textarea
                id="sup-notes"
                rows={2}
                value={notes}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setNotes(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setOpenModal(false)}>
              取消
            </Button>
            {!editingSupplier ? (
              <Button
                variant="secondary"
                disabled={createMutation.isPending || !code.trim() || !name.trim()}
                onClick={() => submitForm(true)}
              >
                保存并继续新增
              </Button>
            ) : null}
            <Button
              disabled={
                createMutation.isPending ||
                updateMutation.isPending ||
                !code.trim() ||
                !name.trim()
              }
              onClick={() => submitForm(false)}
            >
              {editingSupplier ? '保存修改' : '确认新增'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 安全删除 / 归档确认 */}
      <AlertDialog
        open={Boolean(confirmDelete)}
        onOpenChange={(open: boolean) => {
          if (!open) setConfirmDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              确认删除或归档供应商「{confirmDelete?.name}」？
            </AlertDialogTitle>
            <AlertDialogDescription>
              如果该供应商从未参与任何项目的询价且未上传企业证照，将被彻底删除；如果存在历史项目往来或企业资质证照，系统会自动转为「已归档停用」，确保历史记录与档案不受破坏。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (confirmDelete) deleteMutation.mutate(confirmDelete.id);
              }}
            >
              确认执行
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除企业资质证照确认 */}
      <AlertDialog
        open={Boolean(confirmDeleteDoc)}
        onOpenChange={(open: boolean) => {
          if (!open) setConfirmDeleteDoc(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>确认删除证照「{confirmDeleteDoc?.fileName}」？</AlertDialogTitle>
            <AlertDialogDescription>
              删除后该文件将从企业资质档案中移除；如需更新有效期或换发新证，可删除后重新上传。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteQualMutation.isPending}
              onClick={() => {
                if (confirmDeleteDoc) deleteQualMutation.mutate(confirmDeleteDoc.id);
              }}
            >
              {deleteQualMutation.isPending ? '删除中...' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default SuppliersPage;

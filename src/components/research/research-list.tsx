"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useVirtualizer } from "@tanstack/react-virtual";
import { toast } from "sonner";
import { PlusIcon, MicIcon, Loader2Icon } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { useWorkspace } from "@/components/app/workspace-context";
import { uploadAudioForTranscription, pollMediaJob } from "@/lib/audio";
import { SAVE_ERROR, formatDateTime } from "@/lib/format";
import { RESEARCH_STATUSES, type Folder, type ResearchListItem } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusDot } from "./status-dot";
import { ResearchSidebar } from "./research-sidebar";
import { ResearchRowMenu } from "./research-row-menu";

type Props = {
  folders: Folder[];
  researches: ResearchListItem[];
  factCounts: Record<string, number>;
};

export function ResearchList({ folders: initialFolders, researches: initialResearches, factCounts }: Props) {
  const router = useRouter();
  // 一覧の状態はこのコンポーネントが持つ。操作は即座にここへ反映し、サーバ再取得（router.refresh）はしない
  const [folders, setFoldersState] = useState(initialFolders);
  const [researches, setResearchesState] = useState(initialResearches);
  useEffect(() => setFoldersState(initialFolders), [initialFolders]);
  useEffect(() => setResearchesState(initialResearches), [initialResearches]);
  const setFolders = useCallback((u: (fs: Folder[]) => Folder[]) => setFoldersState(u), []);
  const setResearches = useCallback((u: (rs: ResearchListItem[]) => ResearchListItem[]) => setResearchesState(u), []);
  const folderOps = useMemo(
    () => ({
      setFolders,
      unfileResearches: (folderId: string) =>
        setResearches((rs) => rs.map((r) => (r.folder_id === folderId ? { ...r, folder_id: null } : r))),
    }),
    [setFolders, setResearches]
  );
  const researchOps = useMemo(() => ({ setResearches }), [setResearches]);
  const prefetched = useRef(new Set<string>());
  const prefetch = (id: string) => {
    if (prefetched.current.has(id)) return;
    prefetched.current.add(id);
    router.prefetch(`/research/${id}`);
  };
  const params = useSearchParams();
  const folderParam = params.get("folder"); // null = all, "none" = 未分類
  const { workspaceId, userId } = useWorkspace();

  const [q, setQ] = useState("");
  const [status, setStatus] = useState<string>("all");
  const [tag, setTag] = useState<string>("all");
  const [creating, setCreating] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const audioInputRef = useRef<HTMLInputElement>(null);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    researches.forEach((r) => r.tags.forEach((t) => s.add(t)));
    return [...s].sort();
  }, [researches]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return researches.filter((r) => {
      if (folderParam === "none" && r.folder_id !== null) return false;
      if (folderParam && folderParam !== "none" && r.folder_id !== folderParam) return false;
      if (status !== "all" && r.status !== status) return false;
      if (tag !== "all" && !r.tags.includes(tag)) return false;
      if (needle && !`${r.title} ${r.subject}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [researches, folderParam, status, tag, q]);

  const currentFolder = folders.find((f) => f.id === folderParam);
  const heading = folderParam === "none" ? "未分類" : currentFolder ? currentFolder.name : "すべてのリサーチ";

  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 48,
    overscan: 10,
  });

  async function createResearch() {
    setCreating(true);
    const supabase = createClient();
    const { data, error } = await supabase
      .from("research_file")
      .insert({
        id: crypto.randomUUID(),
        workspace_id: workspaceId,
        folder_id: currentFolder?.id ?? null,
        created_by: userId,
        updated_by: userId,
      })
      .select("id")
      .single();
    setCreating(false);
    if (error || !data) {
      toast.error(SAVE_ERROR);
      return;
    }
    router.push(`/research/${data.id}`);
  }

  async function onAudioSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // 同じファイルを連続で選んでも change が発火するようにする
    if (!file) return;

    setTranscribing(true);
    const toastId = toast.loading(`「${file.name}」を書き起こし中…(数十分かかることがあります)`);
    try {
      const { jobId } = await uploadAudioForTranscription(file, { workspaceId, userId }, (done, total) => {
        if (total > 1) toast.loading(`「${file.name}」をアップロード中… (${done}/${total})`, { id: toastId });
      });
      toast.loading(`「${file.name}」を書き起こし中…(数十分かかることがあります)`, { id: toastId });
      // 完了まで数十分かかりうるので、ページ遷移後もバックグラウンドで続けられるよう
      // ここではポーリングだけ行い、画面は離れても良い設計にしてある(次回一覧を開いた時に反映される)。
      const timer = setInterval(async () => {
        const job = await pollMediaJob(jobId);
        if (!job) return;
        if (job.status === "done" && job.research_id) {
          clearInterval(timer);
          setTranscribing(false);
          toast.success("議事録からリサーチを作成しました", { id: toastId });
          router.push(`/research/${job.research_id}`);
        } else if (job.status === "error") {
          clearInterval(timer);
          setTranscribing(false);
          toast.error(`書き起こしに失敗しました: ${job.error_message ?? "不明なエラー"}`, { id: toastId });
        } else {
          toast.loading(`${file.name} を処理中… (${job.status})`, { id: toastId });
        }
      }, 10_000);
    } catch (err) {
      setTranscribing(false);
      toast.error(err instanceof Error ? err.message : SAVE_ERROR, { id: toastId });
    }
  }

  return (
    <div className="flex h-full">
      <ResearchSidebar folders={folders} researches={researches} ops={folderOps} />
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-6 pt-6">
          <div className="flex items-baseline gap-3">
            <h1 className="text-[22px] font-semibold tracking-[-0.01em]">{heading}</h1>
            <span className="text-[13px] text-zinc-500">全 {rows.length} 件 · 更新順</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*,video/mp4,video/quicktime"
              className="hidden"
              onChange={onAudioSelected}
            />
            <Button
              variant="outline"
              onClick={() => audioInputRef.current?.click()}
              disabled={transcribing}
              title="録音(mp3/mp4)をアップロードして議事録からリサーチを自動作成します"
            >
              {transcribing ? <Loader2Icon data-icon="inline-start" className="animate-spin" /> : <MicIcon data-icon="inline-start" />}
              録音から作成
            </Button>
            <Button className="bg-zinc-950" onClick={createResearch} disabled={creating}>
              <PlusIcon data-icon="inline-start" />
              新しくつくる
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 px-6 py-4">
          <Input
            placeholder="タイトル・対象者で検索"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-56"
          />
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-48">
              <SelectValue placeholder="ステータス" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">すべてのステータス</SelectItem>
              {RESEARCH_STATUSES.map((s) => (
                <SelectItem key={s} value={s}>
                  {s}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={tag} onValueChange={setTag}>
            <SelectTrigger className="w-40">
              <SelectValue placeholder="タグ" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">すべてのタグ</SelectItem>
              {allTags.map((t) => (
                <SelectItem key={t} value={t}>
                  {t}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-[minmax(200px,1fr)_40px] md:grid-cols-[minmax(200px,1fr)_160px_40px] lg:grid-cols-[minmax(240px,1fr)_180px_170px_150px_40px] border-y bg-zinc-50 px-6 py-2 text-xs font-medium text-muted-foreground">
          <div>タイトル</div>
          <div className="hidden lg:block">対象者</div>
          <div className="hidden md:block">ステータス</div>
          <div className="hidden lg:block">更新日時</div>
          <div />
        </div>

        {researches.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-12 text-center text-sm text-muted-foreground">
            まだリサーチがありません。『新しくつくる』で面談を記録しましょう
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-1 items-center justify-center p-12 text-sm text-muted-foreground">
            条件に合うリサーチがありません
          </div>
        ) : (
          <div ref={parentRef} className="min-h-0 flex-1 overflow-auto">
            <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
              {virtualizer.getVirtualItems().map((v) => {
                const r = rows[v.index];
                return (
                  <div
                    key={r.id}
                    data-index={v.index}
                    ref={virtualizer.measureElement}
                    className="group absolute left-0 top-0 grid w-full cursor-pointer grid-cols-[minmax(200px,1fr)_40px] md:grid-cols-[minmax(200px,1fr)_160px_40px] lg:grid-cols-[minmax(240px,1fr)_180px_170px_150px_40px] items-center border-b px-6 text-sm hover:bg-zinc-50"
                    style={{ transform: `translateY(${v.start}px)`, height: 48 }}
                    onMouseEnter={() => prefetch(r.id)}
                    onClick={(e) => {
                      const t = e.target as HTMLElement;
                      // Ignore clicks from the row menu, and clicks that bubble from portaled menus/dialogs.
                      if (t.closest("[data-row-menu]") || !e.currentTarget.contains(t)) return;
                      if (document.querySelector("[role=menu],[role=dialog],[role=alertdialog]")) return;
                      router.push(`/research/${r.id}`);
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <StatusDot status={r.status} />
                      <span className="truncate font-medium">{r.title || "無題"}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{factCounts[r.id] ?? 0} ファクト</span>
                    </div>
                    <div className="hidden truncate text-muted-foreground lg:block">{r.subject}</div>
                    <div className="hidden md:block">
                      <Badge variant="secondary">{r.status}</Badge>
                    </div>
                    <div className="hidden text-muted-foreground lg:block">{formatDateTime(r.updated_at)}</div>
                    <div data-row-menu className="flex h-full items-center" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                      <ResearchRowMenu research={r} folders={folders} ops={researchOps} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

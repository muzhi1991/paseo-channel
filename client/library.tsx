import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  catalog,
  loadTemplate,
  installTemplate,
  type Launcher,
} from "../shared/channel";
import { Button, Field, type Colors } from "./controls";

export function Library({
  hostId,
  c,
  apply,
  onBusy,
}: {
  hostId: string;
  c: Colors;
  onBusy: (busy: boolean) => void;
  apply: (name: string, launch: Launcher) => void;
}) {
  const list = useRpc(catalog),
    load = useRpc(loadTemplate),
    install = useRpc(installTemplate);
  const q = useQuery({
    queryKey: ["paseo-channel-library", hostId],
    queryFn: () => list({}),
  });
  const [open, setOpen] = useState(false),
    [url, setUrl] = useState(""),
    [selected, setSelected] = useState("");
  const options = (q.data?.items ?? []).map(({ folder, entry }) => ({
    value: JSON.stringify([folder, entry]),
    label: folder === entry ? folder : folder + " / " + entry,
  }));
  const choice = useMutation({
    mutationFn: async (value: string) => {
      if (value) {
        const [folder, entry] = JSON.parse(value);
        const launch = await load({ folder, entry });
        apply(entry, launch);
      }
      setSelected(value);
    },
  });
  const download = useMutation({
    mutationFn: async () => {
      const { folder } = await install({ url });
      const updated = await q.refetch();
      const match = updated.data?.items.find((item) => item.folder === folder);
      if (match)
        await choice.mutateAsync(JSON.stringify([folder, match.entry]));
      setUrl("");
      setOpen(false);
    },
  });
  const busy = choice.isPending || download.isPending;
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
  return (
    <View style={{ gap: 8 }}>
      <SettingsSelect
        label="服务模板"
        value={selected}
        options={[{ value: "", label: "选择模板…" }, ...options]}
        onValueChange={(v) => choice.mutate(v)}
        disabled={choice.isPending || download.isPending}
      />
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Button
          c={c}
          title={open ? "收起服务目录" : "管理服务目录"}
          icon="Folder"
          onPress={() => setOpen(!open)}
        />
      </View>
      {open && (
        <View style={{ gap: 8 }}>
          <Text selectable style={{ color: c.foregroundMuted }}>
            {q.data?.directory}
          </Text>
          <Text style={{ color: c.foregroundMuted }}>
            每个子目录是一个服务。放入自己的服务后刷新列表。
          </Text>
          <Button c={c} title="刷新列表" onPress={() => void q.refetch()} />
          <Field
            c={c}
            label="Git 仓库或 GitHub 服务目录"
            placeholder="https://github.com/组织/服务"
            value={url}
            onChangeText={setUrl}
          />
          <Button
            c={c}
            title={download.isPending ? "正在安装…" : "从 URL 安装"}
            disabled={!url.trim() || download.isPending}
            onPress={() => download.mutate()}
          />
        </View>
      )}
      {(q.error || choice.error || download.error) && (
        <Text style={{ color: c.statusDanger }}>
          {(q.error || choice.error || download.error)?.message}
        </Text>
      )}
    </View>
  );
}

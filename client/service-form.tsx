import { useState } from "react";
import { Text, View } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Button, Field, type Colors } from "./controls";
import {
  prepare,
  verify,
  editLaunch,
  type Service,
  type Launcher,
} from "../shared/channel";
import type { Registry } from "./registry";
import { Library } from "./library";
type Props = {
  c: Colors;
  hostId: string;
  service?: Service;
  registry: Registry;
  revision: string;
  done: (notice: string) => void;
};
export function ServiceForm(props: Props) {
  const read = useRpc(editLaunch);
  const id = props.service?.id;
  const load = useQuery({
    queryKey: ["channel-edit-launch", props.hostId, id, props.revision],
    queryFn: () => read({ id: id! }),
    enabled: props.service?.target.type === "stdio",
    gcTime: 0,
  });
  if (props.service?.target.type === "stdio" && !load.data && !load.error)
    return <Text style={{ color: props.c.foreground }}>读取启动配置…</Text>;
  return <Editor {...props} initial={load.data} loadFailed={!!load.error} />;
}
function Editor({
  c,
  hostId,
  service,
  registry,
  done,
  initial,
  loadFailed,
}: Props & { initial?: Launcher; loadFailed: boolean }) {
  const make = useRpc(prepare),
    check = useRpc(verify),
    target = service?.target;
  const [type, setType] = useState<"stdio" | "http">(
    target?.type === "stdio" ? "stdio" : "http",
  );
  const [address, setAddress] = useState(
    target?.type === "http" ? target.url : "",
  );
  const [label, setLabel] = useState(service?.label ?? "");
  const [baseline, setBaseline] = useState(service);
  const [token, setToken] = useState(""),
    [removeToken, setRemoveToken] = useState(false),
    [confirm, setConfirm] = useState(false);
  const [cmd, setCmd] = useState(initial?.command ?? ""),
    [args, setArgs] = useState(initial?.args ?? []),
    [cwd, setCwd] = useState(initial?.cwd ?? "");
  const [env, setEnv] = useState(Object.entries(initial?.env ?? {}));
  const keys = env.map(([k]) => k);
  const invalidEnv =
    keys.some((k) => !k || k.includes("=") || k.includes("\0")) ||
    new Set(keys).size !== keys.length;
  const draft = {
    id: service?.id,
    type,
    address,
    label,
    removeToken,
    token: token || undefined,
    launch:
      type === "stdio"
        ? { command: cmd, args, cwd, env: Object.fromEntries(env) }
        : undefined,
  };
  const invalidToken = /[\r\n]/.test(token.trim());
  const valid =
    type === "http"
      ? !!address.trim() && !invalidToken
      : !!cmd.trim() && !invalidEnv;
  const [loadingTemplate, setLoadingTemplate] = useState(false);
  const probe = useMutation({ mutationFn: check });
  function fill(name: string, launch: Launcher) {
    setCmd(launch.command);
    setArgs(launch.args);
    setCwd(launch.cwd);
    setEnv(Object.entries(launch.env));
    if (!label) setLabel(name);
  }
  const mutation = useMutation({
    mutationFn: async (remove: boolean) => {
      if (registry.settings.status !== "ready") throw Error("无法读取服务");
      const services = registry.settings.values.servers;
      const revision = registry.settings.revision;
      const current = services.find((s) => s.id === service?.id);
      if (
        service &&
        (!current ||
          JSON.stringify([current.label, current.target]) !==
            JSON.stringify([baseline?.label, baseline?.target]))
      )
        throw Error(
          current
            ? "此服务已在其他窗口修改，请核对最新配置。"
            : "此服务已被移除",
        );
      let servers: Service[];
      let refresh: string | null | undefined;
      if (remove) {
        if (!service) throw Error("服务已被移除");
        servers = services.filter((s) => s.id !== service.id);
        refresh = current?.agentId;
      } else {
        const result = await make(draft);
        if ("error" in result) throw Error(result.error);
        const row = result.service;
        servers = service
          ? services.map((s) => (s.id === row.id ? row : s))
          : [...services, row];
        if (
          service &&
          JSON.stringify(row.target) !== JSON.stringify(service.target)
        )
          refresh = current?.agentId;
      }
      done(await registry.change.mutateAsync({ servers, revision, refresh }));
    },
  });
  const busy = mutation.isPending || probe.isPending || loadingTemplate;
  const savedToken =
    target?.type === "http" && !!(target.credential || target.headers);
  const latest =
    registry.settings.status === "ready"
      ? registry.settings.values.servers.find((s) => s.id === service?.id)
      : undefined;
  const conflict =
    latest &&
    baseline &&
    JSON.stringify([latest.label, latest.target]) !==
      JSON.stringify([baseline.label, baseline.target]);
  return (
    <View style={{ gap: 16 }}>
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Button
          c={c}
          title="本地 · stdio"
          icon="Terminal"
          primary={type === "stdio"}
          disabled={busy}
          onPress={() => setType("stdio")}
        />
        <Button
          c={c}
          title="远程 MCP · HTTP"
          icon="Globe"
          primary={type === "http"}
          disabled={busy}
          onPress={() => setType("http")}
        />
      </View>
      {loadFailed && (
        <Text style={{ color: c.statusWarning }}>
          无法读取已保存的启动配置。可重新填写或移除此服务。
        </Text>
      )}
      {target?.type === "unavailable" && (
        <Text style={{ color: c.statusWarning }}>{target.reason}</Text>
      )}
      {type === "stdio" && (
        <>
          <Library
            c={c}
            hostId={hostId}
            apply={fill}
            onBusy={setLoadingTemplate}
          />
          <Field
            c={c}
            label="启动程序"
            value={cmd}
            onChangeText={setCmd}
            placeholder="启动命令或可执行文件的绝对路径"
          />
          <View style={{ gap: 6 }}>
            {args.map((arg, i) => (
              <View
                key={i}
                style={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}
              >
                <View style={{ flex: 1 }}>
                  <Field
                    c={c}
                    label={"参数 " + (i + 1)}
                    value={arg}
                    onChangeText={(v) =>
                      setArgs(args.map((x, j) => (i === j ? v : x)))
                    }
                  />
                </View>
                <Button
                  c={c}
                  title={"移除参数 " + (i + 1)}
                  onPress={() => setArgs(args.filter((_, j) => j !== i))}
                />
              </View>
            ))}
            <Button
              c={c}
              title="添加参数"
              icon="Plus"
              onPress={() => setArgs([...args, ""])}
            />
          </View>
          <Field
            c={c}
            label="工作目录（可选）"
            placeholder="/path/to/service"
            value={cwd}
            onChangeText={setCwd}
          />
          {env.map(([key, value], i) => (
            <View
              key={i}
              style={{
                backgroundColor: c.surface1,
                padding: 10,
                gap: 6,
                borderRadius: 6,
              }}
            >
              <Field
                c={c}
                label={"变量名 " + (i + 1)}
                value={key}
                onChangeText={(v) =>
                  setEnv(env.map((pair, j) => (j === i ? [v, value] : pair)))
                }
              />
              <Field
                c={c}
                label={"变量值 " + (i + 1)}
                secureTextEntry={/token|password|secret|key|credential/i.test(
                  key,
                )}
                value={value}
                onChangeText={(v) =>
                  setEnv(env.map((pair, j) => (j === i ? [key, v] : pair)))
                }
              />
              <Button
                c={c}
                title={"移除变量 " + (i + 1)}
                onPress={() => setEnv(env.filter((_, j) => j !== i))}
              />
            </View>
          ))}
          <Button
            c={c}
            title="添加环境变量"
            icon="Plus"
            onPress={() => setEnv([...env, ["", ""]])}
          />
          {invalidEnv && (
            <Text style={{ color: c.statusDanger }}>
              请为每行填写不同的变量名。
            </Text>
          )}
        </>
      )}
      {type === "http" && (
        <>
          <Field
            c={c}
            label="MCP 服务地址"
            value={address}
            onChangeText={setAddress}
            placeholder="https://example.com/mcp"
          />
          <Field
            c={c}
            label="Bearer Token（可选）"
            value={token}
            onChangeText={(v) => {
              setToken(v);
              setRemoveToken(false);
            }}
            secureTextEntry
            placeholder={
              savedToken && !removeToken
                ? "已保存，留空以保留"
                : "服务无需认证时留空"
            }
          />
          {invalidToken && (
            <Text style={{ color: c.statusDanger }}>Token 须为单行。</Text>
          )}
          {target?.type === "http" && target.headers && (
            <Text style={{ color: c.foregroundMuted }}>
              此服务含迁移的 HTTP 请求头，可通过移除凭据清除。
            </Text>
          )}
          {savedToken && (
            <Button
              c={c}
              title={removeToken ? "撤销移除凭据" : "移除已保存的凭据"}
              onPress={() => {
                setRemoveToken(!removeToken);
                setToken("");
              }}
            />
          )}
        </>
      )}
      <Field
        c={c}
        label="显示名称（可选）"
        value={label}
        onChangeText={setLabel}
        placeholder={type === "http" ? "默认使用主机名" : "默认使用服务名"}
      />
      <View style={{ alignItems: "flex-start", gap: 6 }}>
        <Button
          c={c}
          title={probe.isPending ? "正在验证…" : "验证连接"}
          icon="Activity"
          disabled={!valid || busy}
          onPress={() => probe.mutate(draft)}
        />
        {type === "stdio" && (
          <Text style={{ color: c.foregroundMuted }}>
            验证会优先复用当前连接。未连接的 stdio 服务会临时启动一次。
          </Text>
        )}
        {JSON.stringify(draft) === JSON.stringify(probe.variables) &&
          (probe.data || probe.error) && (
            <Text
              accessibilityRole="alert"
              style={{
                color: probe.data?.ok ? c.statusSuccess : c.statusDanger,
              }}
            >
              {probe.data?.message ||
                probe.error?.message ||
                "验证失败，请检查 daemon 连接。"}
            </Text>
          )}
      </View>
      {conflict && (
        <View style={{ gap: 6 }}>
          <Text style={{ color: c.statusWarning }}>
            服务「{latest.label}
            」已被修改。保留草稿继续保存会覆盖同一服务的配置。
          </Text>
          <Button
            c={c}
            title="保留草稿，按最新版本继续"
            onPress={() => setBaseline(latest)}
          />
        </View>
      )}
      {mutation.error && (
        <Text style={{ color: c.statusDanger }}>{mutation.error.message}</Text>
      )}
      {confirm && (
        <Text style={{ color: c.foreground }}>
          移除「{service?.label}」并解除它的绑定？
        </Text>
      )}
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        {confirm ? (
          <>
            <Button
              c={c}
              title="确认移除"
              danger
              disabled={busy}
              onPress={() => mutation.mutate(true)}
            />
            <Button
              c={c}
              title="取消"
              disabled={busy}
              onPress={() => setConfirm(false)}
            />
          </>
        ) : (
          <>
            <Button
              c={c}
              primary
              title="保存服务"
              disabled={busy || !valid}
              onPress={() => mutation.mutate(false)}
            />
            {service && (
              <Button
                c={c}
                title="移除服务"
                danger
                disabled={busy}
                onPress={() => setConfirm(true)}
              />
            )}
          </>
        )}
      </View>
    </View>
  );
}

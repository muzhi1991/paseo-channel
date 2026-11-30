import { Pressable, Text, View } from "react-native";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { TextInputProps } from "react-native";

export type Colors = PluginTheme["colors"];
export function Button({
  c,
  title,
  onPress,
  icon,
  primary,
  disabled,
  danger,
}: {
  c: Colors;
  title: string;
  onPress: () => void;
  icon?: string;
  primary?: boolean;
  disabled?: boolean;
  danger?: boolean;
}) {
  const color = primary
    ? c.accentForeground
    : danger
      ? c.statusDanger
      : c.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        gap: 6,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 12,
        minHeight: 36,
        borderRadius: 7,
        backgroundColor: primary ? c.accent : pressed ? c.surface2 : c.surface1,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      {icon && <Icon name={icon} color={color} size={15} />}
      <Text style={{ color, fontSize: 14, fontWeight: "600" }}>{title}</Text>
    </Pressable>
  );
}
export function Field({
  c,
  label,
  ...props
}: { c: Colors; label: string } & TextInputProps) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: c.foreground, fontWeight: "600" }}>{label}</Text>
      <TextInput
        {...props}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        placeholderTextColor={c.foregroundMuted}
        style={{
          color: c.foreground,
          backgroundColor: c.surface0,
          borderColor: c.border,
          borderWidth: 1,
          borderRadius: 7,
          paddingHorizontal: 12,
          minHeight: 42,
        }}
      />
    </View>
  );
}

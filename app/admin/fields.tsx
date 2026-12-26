import type { ReactNode } from "react";

export function SelectField({
  label,
  value,
  onChange,
  required,
  children,
}: {
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  required?: boolean;
  children: ReactNode;
}) {
  return (
    <label className="field">
      {label}
      <select
        value={value}
        required={required}
        onChange={(e) => onChange(e.target.value)}
      >
        {children}
      </select>
    </label>
  );
}

export function ModelOptions({
  models,
}: {
  models: { id: string; name: string; version: number }[];
}) {
  return (
    <>
      <option value="">请选择</option>
      {models.map(({ id, name, version }) => (
        <option key={id} value={id}>
          {name} · v{version}
        </option>
      ))}
    </>
  );
}

export function StatusChecks({
  options,
  selected,
  onChange,
}: {
  options: string[];
  selected: string[];
  onChange: (statuses: string[]) => void;
}) {
  return options.map((status) => (
    <label className="check" key={status}>
      <input
        type="checkbox"
        checked={selected.includes(status)}
        onChange={(e) => {
          onChange(
            e.target.checked
              ? [...selected, status]
              : selected.filter((s) => s !== status),
          );
        }}
      />
      {status || "未填写状态"}
    </label>
  ));
}

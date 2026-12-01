import React, { useEffect, useMemo, useState } from "react";
import { Plus, Sparkles, Trash2, X } from "lucide-react";
import {
  SmartCollectionRule,
  SmartRuleField,
  SmartRuleOp,
} from "../types/darkknight";
import { evaluateSmartCollection } from "../services/backend";
import { useCatalog, useUi } from "../store/useDarkKnightStore";

const FIELD_OPTIONS: ReadonlyArray<{
  value: SmartRuleField;
  label: string;
  defaultOp: SmartRuleOp;
  defaultValue: string;
}> = [
  { value: "rating", label: "Star Rating", defaultOp: "gte", defaultValue: "4" },
  { value: "flag", label: "Flag Status", defaultOp: "eq", defaultValue: "pick" },
  {
    value: "colorLabel",
    label: "Color Label",
    defaultOp: "eq",
    defaultValue: "blue",
  },
  {
    value: "hasEdits",
    label: "Develop State",
    defaultOp: "eq",
    defaultValue: "true",
  },
  { value: "format", label: "Format", defaultOp: "eq", defaultValue: "raw" },
  { value: "keyword", label: "Keyword", defaultOp: "eq", defaultValue: "" },
  {
    value: "cameraModel",
    label: "Camera Model",
    defaultOp: "contains",
    defaultValue: "",
  },
  {
    value: "fileName",
    label: "File Name",
    defaultOp: "contains",
    defaultValue: "",
  },
];

const OP_OPTIONS: ReadonlyArray<{ value: SmartRuleOp; label: string }> = [
  { value: "eq", label: "is" },
  { value: "neq", label: "is not" },
  { value: "gte", label: "is at least (≥)" },
  { value: "lte", label: "is at most (≤)" },
  { value: "contains", label: "contains" },
];

const DEFAULT_RULE: SmartCollectionRule = {
  field: "rating",
  op: "gte",
  value: "4",
};

export const SmartCollectionModal: React.FC = () => {
  const { smartCollectionModalOpen, closeSmartCollectionModal } = useUi();
  const { allPhotos, createSmartCollection } = useCatalog();

  const [name, setName] = useState("");
  const [matchMode, setMatchMode] = useState<"all" | "any">("all");
  const [rules, setRules] = useState<SmartCollectionRule[]>([{ ...DEFAULT_RULE }]);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (smartCollectionModalOpen) {
      setName("");
      setMatchMode("all");
      setRules([{ ...DEFAULT_RULE }]);
      setIsSaving(false);
    }
  }, [smartCollectionModalOpen]);

  const liveMatchCount = useMemo(() => {
    if (!smartCollectionModalOpen) return 0;
    return allPhotos.reduce(
      (acc, photo) =>
        acc + (evaluateSmartCollection(photo, { matchMode, rules }) ? 1 : 0),
      0
    );
  }, [allPhotos, matchMode, rules, smartCollectionModalOpen]);

  if (!smartCollectionModalOpen) return null;

  const updateRule = (idx: number, patch: Partial<SmartCollectionRule>) => {
    setRules((prev) =>
      prev.map((rule, i) => (i === idx ? { ...rule, ...patch } : rule))
    );
  };

  const handleFieldChange = (idx: number, nextField: SmartRuleField) => {
    const spec =
      FIELD_OPTIONS.find((f) => f.value === nextField) ?? FIELD_OPTIONS[0];
    updateRule(idx, {
      field: nextField,
      op: spec.defaultOp,
      value: spec.defaultValue,
    });
  };

  const handleAddRule = () => {
    setRules((prev) => [
      ...prev,
      { field: "colorLabel", op: "eq", value: "blue" },
    ]);
  };

  const handleRemoveRule = (idx: number) => {
    setRules((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== idx) : prev));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || rules.length === 0 || isSaving) return;
    setIsSaving(true);
    try {
      await createSmartCollection({
        name: trimmed,
        matchMode,
        rules,
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="smart-collection-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSmartCollectionModal();
      }}
    >
      <div
        className="modal-card smart-modal-card"
        data-testid="smart-collection-modal"
      >
        <div className="modal-header">
          <h2 id="smart-collection-modal-title" className="modal-title">
            <Sparkles size={15} />
            <span>Create Smart Collection</span>
          </h2>
          <button
            type="button"
            className="modal-close-btn"
            onClick={closeSmartCollectionModal}
            aria-label="Close smart collection modal"
          >
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="modal-body smart-modal-body">
            <div className="smart-form-row">
              <label className="smart-field-label" htmlFor="smart-name-input">
                Collection Name
              </label>
              <input
                id="smart-name-input"
                type="text"
                data-testid="smart-name-input"
                className="smart-text-input"
                placeholder="e.g. 4+ Star Blue Selects"
                maxLength={64}
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="smart-match-row">
              <span className="smart-field-label">Match</span>
              <select
                data-testid="smart-match-mode"
                className="smart-select"
                value={matchMode}
                onChange={(e) =>
                  setMatchMode(e.target.value === "any" ? "any" : "all")
                }
              >
                <option value="all">all of the following rules</option>
                <option value="any">any of the following rules</option>
              </select>
            </div>

            <div className="smart-rules-list">
              {rules.map((rule, idx) => (
                <div key={idx} className="smart-rule-row">
                  <select
                    data-testid={`smart-rule-field-${idx}`}
                    className="smart-select smart-rule-field"
                    value={rule.field}
                    onChange={(e) =>
                      handleFieldChange(idx, e.target.value as SmartRuleField)
                    }
                  >
                    {FIELD_OPTIONS.map((f) => (
                      <option key={f.value} value={f.value}>
                        {f.label}
                      </option>
                    ))}
                  </select>

                  <select
                    data-testid={`smart-rule-op-${idx}`}
                    className="smart-select smart-rule-op"
                    value={rule.op}
                    onChange={(e) =>
                      updateRule(idx, { op: e.target.value as SmartRuleOp })
                    }
                  >
                    {OP_OPTIONS.map((op) => (
                      <option key={op.value} value={op.value}>
                        {op.label}
                      </option>
                    ))}
                  </select>

                  {rule.field === "flag" ? (
                    <select
                      data-testid={`smart-rule-value-${idx}`}
                      className="smart-select smart-rule-value"
                      value={rule.value}
                      onChange={(e) =>
                        updateRule(idx, { value: e.target.value })
                      }
                    >
                      <option value="pick">Picked</option>
                      <option value="none">Unflagged</option>
                      <option value="reject">Rejected</option>
                    </select>
                  ) : rule.field === "colorLabel" ? (
                    <select
                      data-testid={`smart-rule-value-${idx}`}
                      className="smart-select smart-rule-value"
                      value={rule.value}
                      onChange={(e) =>
                        updateRule(idx, { value: e.target.value })
                      }
                    >
                      <option value="red">Red</option>
                      <option value="yellow">Yellow</option>
                      <option value="green">Green</option>
                      <option value="blue">Blue</option>
                      <option value="purple">Purple</option>
                      <option value="none">None</option>
                    </select>
                  ) : rule.field === "hasEdits" ? (
                    <select
                      data-testid={`smart-rule-value-${idx}`}
                      className="smart-select smart-rule-value"
                      value={rule.value}
                      onChange={(e) =>
                        updateRule(idx, { value: e.target.value })
                      }
                    >
                      <option value="true">Edited</option>
                      <option value="false">Unedited</option>
                    </select>
                  ) : rule.field === "rating" ? (
                    <input
                      type="number"
                      min={0}
                      max={5}
                      step={1}
                      data-testid={`smart-rule-value-${idx}`}
                      className="smart-text-input smart-rule-value tabular-nums"
                      value={rule.value}
                      onChange={(e) =>
                        updateRule(idx, { value: e.target.value })
                      }
                    />
                  ) : (
                    <input
                      type="text"
                      data-testid={`smart-rule-value-${idx}`}
                      className="smart-text-input smart-rule-value"
                      placeholder={
                        rule.field === "format"
                          ? "raw, dng, jpeg..."
                          : rule.field === "keyword"
                            ? "e.g. portrait"
                            : "Value..."
                      }
                      value={rule.value}
                      onChange={(e) =>
                        updateRule(idx, { value: e.target.value })
                      }
                    />
                  )}

                  <button
                    type="button"
                    className="collection-action-btn is-danger"
                    disabled={rules.length <= 1}
                    onClick={() => handleRemoveRule(idx)}
                    title="Remove rule"
                    aria-label={`Remove rule ${idx + 1}`}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>

            <div className="smart-rules-toolbar">
              <button
                type="button"
                data-testid="btn-add-smart-rule"
                className="dk-btn dk-btn-subtle dk-btn-sm"
                onClick={handleAddRule}
              >
                <Plus size={12} />
                <span>Add Rule</span>
              </button>

              <span className="smart-preview-count tabular-nums">
                Matches <strong>{liveMatchCount}</strong> of {allPhotos.length}{" "}
                photo{allPhotos.length === 1 ? "" : "s"}
              </span>
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="dk-btn dk-btn-ghost"
              onClick={closeSmartCollectionModal}
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="btn-save-smart-collection"
              className="dk-btn dk-btn-primary"
              disabled={!name.trim() || rules.length === 0 || isSaving}
            >
              Create Smart Collection
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

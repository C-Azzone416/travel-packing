"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSaveStatus } from "@/components/shell/SaveStatus";
import { Button } from "@/components/ui/Button";
import { ModalSheet } from "@/components/ui/ModalSheet";
import { Switch } from "@/components/ui/Switch";
import type { Scope } from "@/domain/trip";
import {
  TripsSourceError,
  type NewToiletryItem,
  type TripChange,
} from "@/features/trips/trips-source";
import { ScopeChoice } from "./ScopeChoice";

export interface AddToiletryFormProps {
  destination: string;
  saving: boolean;
  onClose: () => void;
  onSave: (item: NewToiletryItem) => Promise<TripChange>;
  /** Sends the frozen write; `retryable` gates the top-bar Retry and `after` runs on success. */
  onWrite: (write: () => Promise<TripChange>, retryable: () => boolean, after: () => void) => void;
  /** Filled in when the person arrives from "＋ Add item" with Bathroom chosen. */
  initialName?: string;
  initialQty?: number;
}

// Refusals that prove nothing was saved: retrying the same request cannot help.
const FINAL = new Set(["STALE", "INVALID_INPUT", "NOT_FOUND", "REJECTED"]);

// Adds one normal Bathroom checkbox, for this trip or for future trips too, optionally flagged Pack last.
export function AddToiletryForm({
  destination,
  saving,
  onClose,
  onSave,
  onWrite,
  initialName = "",
  initialQty = 1,
}: AddToiletryFormProps) {
  const { discard } = useSaveStatus();
  const [name, setName] = useState(initialName);
  const [qty, setQty] = useState(String(initialQty));
  const [packLast, setPackLast] = useState(false);
  const [scope, setScope] = useState<Scope>("this-trip");
  const [nameError, setNameError] = useState(false);
  const [qtyError, setQtyError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"final" | "unsure" | null>(null);
  const alive = useRef(true);
  const form = useRef<HTMLFormElement>(null);
  // This opening's one frozen intent (#553): the same id and request on every Retry, local or top-bar.
  const operation = useRef<{
    retired: boolean;
    pending: boolean;
    final: boolean;
    write: () => Promise<TripChange>;
  } | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (operation.current) {
        operation.current.retired = true;
        discard(operation.current.write);
      }
    };
  }, [discard]);
  const locked = busy || saving || operation.current !== null;

  function close() {
    alive.current = false;
    if (operation.current) {
      operation.current.retired = true;
      discard(operation.current.write);
    }
    onClose();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    // Enter in a field submits the form too. Once frozen, only Retry sends this request again.
    if (operation.current || locked || !alive.current) return;
    const trimmed = name.trim();
    const count = Number(qty);
    const badName = trimmed === "" || trimmed.length > 120;
    const badQty = !Number.isInteger(count) || count < 1 || count > 999;
    setNameError(badName);
    setQtyError(badQty);
    if (badName || badQty) return;
    const item: NewToiletryItem = Object.freeze({
      intentId: crypto.randomUUID(),
      name: trimmed,
      qty: count,
      packLast,
      scope,
    });
    const op = {
      retired: false,
      pending: false,
      final: false,
      write: async (): Promise<TripChange> => {
        if (op.retired || op.pending || op.final) throw new TripsSourceError("STALE");
        op.pending = true;
        if (alive.current && operation.current === op) {
          setBusy(true);
          setFailure(null);
        }
        try {
          return await onSave(item);
        } catch (error) {
          op.final = error instanceof TripsSourceError && FINAL.has(error.message);
          if (alive.current && !op.retired && operation.current === op)
            setFailure(op.final ? "final" : "unsure");
          throw error;
        } finally {
          op.pending = false;
          if (alive.current && !op.retired && operation.current === op) setBusy(false);
        }
      },
    };
    // Registered synchronously: a second submit can arrive before React renders the disabled state.
    operation.current = op;
    if (form.current?.contains(document.activeElement))
      form.current
        .closest("[role=dialog]")
        ?.querySelector<HTMLButtonElement>("[data-modal-close]")
        ?.focus();
    send(op);
  }

  function send(op = operation.current) {
    if (!op || op.pending || op.retired || op.final) return;
    onWrite(
      op.write,
      () => !op.pending && !op.retired && !op.final,
      () => {
        if (alive.current && !op.retired && operation.current === op) close();
      },
    );
  }

  return (
    <ModalSheet
      open
      showClose
      title="Add a Bathroom item"
      description="Create a normal toiletry checklist item."
      onClose={close}
    >
      <form ref={form} className="form-grid" onSubmit={submit} noValidate autoComplete="off">
        <label className="field">
          Item name
          <input
            name="packing-item-name"
            value={name}
            maxLength={50}
            placeholder="Face wash"
            autoComplete="off"
            disabled={locked}
            aria-invalid={nameError}
            aria-describedby={nameError ? "toiletry-name-error" : undefined}
            onChange={(event) => {
              setName(event.target.value);
              setNameError(false);
            }}
          />
        </label>
        {nameError ? (
          <span id="toiletry-name-error" className="field-error" role="alert">
            Enter a name.
          </span>
        ) : null}
        <label className="field">
          Quantity
          <input
            name="qty"
            type="number"
            min={1}
            max={30}
            value={qty}
            disabled={locked}
            aria-invalid={qtyError}
            aria-describedby={qtyError ? "toiletry-qty-error" : undefined}
            onChange={(event) => {
              setQty(event.target.value);
              setQtyError(false);
            }}
          />
        </label>
        {qtyError ? (
          <span id="toiletry-qty-error" className="field-error" role="alert">
            Enter a whole number from 1 to 999.
          </span>
        ) : null}
        <ScopeChoice
          legend="Apply this addition to"
          destination={destination}
          value={scope}
          onChange={setScope}
          disabled={locked}
        />
        <Switch
          label="Pack last"
          description="Optional timing flag. New items default off."
          checked={packLast}
          onChange={setPackLast}
          disabled={locked}
        />
        <div className="callout">
          <strong>Bathroom item.</strong> This creates one normal checkbox in Toiletries. Pack last
          stays an optional timing flag.
        </div>
        {failure ? (
          <div role="alert">
            <p>
              {failure === "final"
                ? "Couldn’t complete this request. Close and review your list before adding again."
                : "Couldn’t confirm this item was added. Retry sends the same request and adds it at most once. It may already be saved. If you close, reload the list before adding again."}
            </p>
            {failure === "unsure" ? (
              <Button disabled={busy} onClick={() => send()}>
                Retry adding
              </Button>
            ) : null}
            <Button variant="secondary" onClick={close}>
              Close
            </Button>
          </div>
        ) : null}
        <Button type="submit" disabled={locked}>
          Add toiletry item
        </Button>
      </form>
    </ModalSheet>
  );
}

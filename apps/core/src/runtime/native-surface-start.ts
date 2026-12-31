import {
  nativeRuntimeResultToHost,
  type NativeRuntime,
} from "@stanley2058/lilac-surface-native/runtime";

/** Before the surfaces exist, so that no output of an earlier run is missed. */
export async function startNativeOutput(native: NativeRuntime): Promise<void> {
  nativeRuntimeResultToHost(await native.startOutput());
}

/** Once the runner exists, and before it takes back the requests that it accepted. */
export async function recoverNativeSurface(native: NativeRuntime): Promise<void> {
  nativeRuntimeResultToHost(await native.recoverOperator());
  nativeRuntimeResultToHost(await native.execution.recoverMutations());
}

/** Sends what still waits, before the maintenance deletes the records of ended requests. */
export async function resumeNativeExecution(native: NativeRuntime): Promise<void> {
  nativeRuntimeResultToHost(await native.execution.kick());
}

/** Last, when everything that a client can ask for works. */
export function openNativeIngress(native: NativeRuntime): void {
  nativeRuntimeResultToHost(native.startIngress());
}

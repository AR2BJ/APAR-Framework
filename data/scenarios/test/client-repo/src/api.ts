import { components } from "./generated-types";

type UserDTO = components["schemas"]["User"];

export function getDisplayName(user: UserDTO): string {
  return user.user_name ?? ""; // این خط باید خطا بده چون generated-types فقط username داره
}

export function processUser(user: UserDTO) {
  console.log("Processing:", user.user_name);
  return user.user_name?.toUpperCase() ?? "";
}

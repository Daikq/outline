import {
  parseGroupsFromClaimValue,
  parseGroupsFromProfile,
} from "./parseGroupsFromClaim";

describe("parseGroupsFromClaimValue", () => {
  it("should return an empty array for empty values", () => {
    expect(parseGroupsFromClaimValue(undefined)).toEqual([]);
    expect(parseGroupsFromClaimValue(null)).toEqual([]);
    expect(parseGroupsFromClaimValue("")).toEqual([]);
    expect(parseGroupsFromClaimValue([])).toEqual([]);
  });

  it("should parse string group names", () => {
    expect(parseGroupsFromClaimValue(["admins", "developers"])).toEqual([
      { id: "admins", name: "admins" },
      { id: "developers", name: "developers" },
    ]);
  });

  it("should parse comma-separated group names", () => {
    expect(parseGroupsFromClaimValue("admins, developers")).toEqual([
      { id: "admins", name: "admins" },
      { id: "developers", name: "developers" },
    ]);
  });

  it("should parse group objects with id and name", () => {
    expect(
      parseGroupsFromClaimValue([
        { id: "group-1", name: "Admins" },
        { sub: "group-2", displayName: "Developers" },
      ])
    ).toEqual([
      { id: "group-1", name: "Admins" },
      { id: "group-2", name: "Developers" },
    ]);
  });
});

describe("parseGroupsFromProfile", () => {
  it("should read groups from a nested claim path", () => {
    expect(
      parseGroupsFromProfile(
        {
          sub: "user-1",
          custom: {
            groups: ["team-a"],
          },
        },
        "custom.groups"
      )
    ).toEqual([{ id: "team-a", name: "team-a" }]);
  });

  it("should read groups from the default claim name", () => {
    expect(
      parseGroupsFromProfile(
        {
          groups: ["admins"],
        },
        "groups"
      )
    ).toEqual([{ id: "admins", name: "admins" }]);
  });
});

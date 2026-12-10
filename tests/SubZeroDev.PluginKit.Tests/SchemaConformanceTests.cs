using System.Text.Json;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Tests;

public sealed class SchemaConformanceTests
{
    private static readonly Dictionary<string, ContractSchema> ByName = new(StringComparer.Ordinal)
    {
        ["plugin-manifest"] = ContractSchema.PluginManifest,
        ["result-envelope"] = ContractSchema.ResultEnvelope,
        ["app-profile-manifest"] = ContractSchema.AppProfileManifest,
        ["extension-descriptor"] = ContractSchema.ExtensionDescriptor,
        ["package-descriptor"] = ContractSchema.PackageDescriptor,
    };

    public static TheoryData<string, string, string> Fixtures()
    {
        var data = new TheoryData<string, string, string>();
        var root = Corpus.PathOf("fixtures", "schemas");
        foreach (var schemaDirectory in Directory.EnumerateDirectories(root).Order(StringComparer.Ordinal))
        {
            foreach (var expectation in new[] { "valid", "invalid" })
            {
                var directory = Path.Combine(schemaDirectory, expectation);
                if (!Directory.Exists(directory))
                {
                    continue;
                }

                foreach (var file in Directory.EnumerateFiles(directory, "*.json").Order(StringComparer.Ordinal))
                {
                    data.Add(Path.GetFileName(schemaDirectory), expectation, Path.GetFileName(file));
                }
            }
        }

        return data;
    }

    [Fact]
    public void All_five_contract_schemas_compile()
    {
        var set = ContractSchemas.CreateSet();
        foreach (var schema in Enum.GetValues<ContractSchema>())
        {
            Assert.True(set.Contains(ContractSchemas.IdOf(schema)), schema.ToString());
        }
    }

    [Theory]
    [MemberData(nameof(Fixtures))]
    public void Schema_fixture_matches_its_expectation(string schema, string expectation, string file)
    {
        var instance = Corpus.Read("fixtures", "schemas", schema, expectation, file);
        var result = ContractSchemas.Validate(ByName[schema], instance);
        Assert.True(result.IsValid == (expectation == "valid"), string.Join("; ", result.Errors));
    }

    [Fact]
    public void Duplicate_member_names_are_refused()
    {
        Assert.False(StrictJson.TryParse("""{"a":1,"a":2}"""u8.ToArray(), out _));
    }

    [Fact]
    public void Canonical_json_sorts_members_by_utf16_code_unit()
    {
        using var document = JsonDocument.Parse("""{"b":1,"a":[true,null,1.5e3],"€":"x","😀":0}""");
        Assert.Equal("""{"a":[true,null,1500],"b":1,"€":"x","😀":0}""", CanonicalJson.Serialize(document.RootElement));
    }

    [Theory]
    [InlineData(0.0, "0")]
    [InlineData(1e21, "1e+21")]
    [InlineData(1e20, "100000000000000000000")]
    [InlineData(0.000001, "0.000001")]
    [InlineData(1e-7, "1e-7")]
    [InlineData(123.456, "123.456")]
    [InlineData(5e-324, "5e-324")]
    public void Canonical_numbers_follow_ecmascript(double value, string expected) =>
        Assert.Equal(expected, CanonicalJson.FormatNumber(value));
}

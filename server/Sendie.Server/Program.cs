using Sendie.Server;

var builder = WebApplication.CreateBuilder(args);
builder.AddSendieServices();
var app = builder.Build();
app.UseSendie();
app.Run();

public partial class Program { }

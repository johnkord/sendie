# Build stage
FROM mcr.microsoft.com/dotnet/sdk:10.0.404@sha256:cf3f65c82e25016f002204a1940137934f5a368b4fa7084b6b744b08a4832eff AS build
WORKDIR /src

# Copy csproj and restore
COPY Sendie.Server.csproj .
RUN dotnet restore

# Copy everything else and build
COPY . .
RUN dotnet publish --no-restore -c Release -o /app/publish

# Runtime stage
FROM mcr.microsoft.com/dotnet/aspnet:11.0.0@sha256:529e320c926237e4e65460db697c580d8f83c0c573bb340e6846a7e8d46cb8bf AS runtime
WORKDIR /app

# Use the non-root app identity built into Microsoft .NET images. Pre-create
# the data dirs that Data Protection / AllowListService write into.
RUN mkdir -p /app/data/keys \
 && chown -R app:app /app \
 && chmod 700 /app/data/keys
USER $APP_UID

# Copy published output owned by the runtime user
COPY --from=build --chown=app:app /app/publish .
COPY LICENSE.txt .
COPY licenses/AspNet.Security.OAuth.Discord.txt ./licenses/

# Expose port
EXPOSE 8080

# Set environment variables
ENV ASPNETCORE_URLS=http://127.0.0.1:8080
ENV ASPNETCORE_ENVIRONMENT=Production

ENTRYPOINT ["dotnet", "Sendie.Server.dll"]
